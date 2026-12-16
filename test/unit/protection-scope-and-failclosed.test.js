import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { DaemonCore, EventLog } from '../../dist/daemon/index.js';
import { WorldProtectionStore } from '../../dist/daemon/world-protection-store.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const DIM = 'overworld';
const HOME = { x: 100, y: 64, z: 200 };
const SEED = '0123456789abcdef';
const PLAYER = 'Alice';

function makeTempDir(t, prefix = 'ovo-a2-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function protectionFileName(worldKey) {
  const clean = worldKey.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 48);
  const hash = createHash('sha256').update(worldKey).digest('hex').slice(0, 12);
  return `${clean || 'world'}-${hash}.json`;
}

async function createRig(t, { dir = null, seed = SEED, lanMotd = 'demo', spawnPos = { x: 12, y: 80, z: 27 }, ambiguous = false, fixedWorld = null, init = null, autoConnect = true } = {}) {
  let now = 100_000;
  const clock = () => now;
  const policy = new BlockWritePolicy();
  const body = new FakeBodyAdapter({ position: { ...HOME }, blockPolicy: policy, inventory: { dirt: 4, cobblestone: 12, cooked_beef: 4, iron_pickaxe: 1 } });
  body.getWorldFingerprint = () => seed;
  body.getWorldIdentity = () => ({ hashedSeed: seed, spawnPos, lanMotd, ambiguous });
  const core = new DaemonCore({
    body, clock, eventLog: new EventLog({ clock }),
    owners: new OwnerRegistry({ owners: [PLAYER], authMode: 'offline' }),
    ...(fixedWorld ? { profileMeta: new Map([['local', { worldKey: fixedWorld }]]) } : {}),
    memoryDir: dir, tracePath: null, metricsPath: null, ambientChat: false,
  });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await core.close(); } };
  t.after(close);
  init?.(core, body, policy);
  if (autoConnect) await core.call('connect', { profile: 'local' });
  return {
    core, body, policy, close,
    mem: (args) => core.call('memory', args),
    sayOwner: (text) => body.emit('chat', { epoch: core.epoch, name: PLAYER, text }),
    digCheck: (pos = HOME) => policy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: DIM, pos, isTargetEmpty: false }),
    useChestCheck: (pos = HOME, partnerPos = null) => policy.checkUse({ worldProfile: 'local', dimension: DIM, pos, partnerPos, bufferRadius: 0, actionKind: 'container', blockName: 'chest' }),
    useSelfCheck: (pos = HOME) => policy.checkUse({ worldProfile: 'local', dimension: DIM, pos, bufferRadius: 0, actionKind: 'self_item', blockName: 'cooked_beef' }),
  };
}

test('R01 regression: restart on temp dir with hashedSeed + spawnPos + lanMotd denies first dig before protection(list)', async (t) => {
  const dir = makeTempDir(t);
  const a = await createRig(t, { dir });
  const prop = await a.mem({ action: 'protection', op: 'propose', player: PLAYER, label: 'garden', pos: HOME, meta: { radius: 4, down: 2, up: 5 } });
  assert.equal(prop.status, 'pending');
  a.sayOwner('确认');
  assert.equal(a.digCheck().allowed, false);
  await a.close();

  const b = await createRig(t, { dir });
  const firstDig = b.digCheck();
  const firstChest = b.useChestCheck();
  assert.equal(firstDig.allowed, false, 'first dig after restart must be denied before protection(list)');
  assert.equal(firstChest.allowed, false, 'first container use after restart must be denied before protection(list)');
  const listed = await b.mem({ action: 'protection', op: 'list' });
  assert.equal(listed.zones.length, 1);
  assert.equal(b.digCheck().allowed, false);
});

test('R02 regression: legacy-key cached single & double chests purge immediately, block recall/world_get, reject late container_observed, and revoke open window', async (t) => {
  const halfA = { x: 100, y: 64, z: 200 };
  const halfB = { x: 101, y: 64, z: 200 };
  const singlePos = { x: 105, y: 64, z: 200 };
  const closedWindows = [];
  const a = await createRig(t, {
    init: (_core, body) => {
      body.setBlock(halfA, { name: 'chest', properties: { facing: 'north', type: 'left' } });
      body.setBlock(halfB, { name: 'chest', properties: { facing: 'north', type: 'right' } });
      body.setBlock(singlePos, { name: 'chest', properties: { facing: 'north', type: 'single' } });
      const win = { id: 42, type: 'minecraft:generic_9x3', slots: [] };
      const bot = { currentWindow: win, game: { dimension: DIM } };
      body.driver = {
        session: {
          bot,
          lastOpenedContainer: { epoch: 1, dimension: DIM, pos: halfB, block: 'chest', windowId: 42 },
        },
        closeWindowSafely: (_s, b, w) => {
          closedWindows.push(w.id);
          if (b.currentWindow === w) b.currentWindow = null;
          return true;
        },
      };
    },
  });

  const legacyKey = a.core._activeWorldKey();
  assert.equal(legacyKey, `local.seed-${SEED}`);
  a.core.memoryStore.syncContainerSnapshot({ worldKey: legacyKey, dimension: DIM, pos: halfA, partnerPos: halfB, containerType: 'chest', slots: [{ name: 'diamond', count: 3, slot: 0 }], updatedAt: Date.now() });
  a.core.memoryStore.syncContainerSnapshot({ worldKey: legacyKey, dimension: DIM, pos: singlePos, containerType: 'chest', slots: [{ name: 'emerald', count: 2, slot: 0 }], updatedAt: Date.now() });
  assert.equal((await a.mem({ action: 'world_get' })).containers.length, 2);

  // Confirm private chest on halfA -> purges double chest (including halfB) & revokes open window on halfB
  const p1 = await a.mem({ action: 'protection', op: 'propose_private_chest', player: PLAYER, pos: halfA, label: 'priv-double' });
  assert.equal(p1.status, 'pending');
  a.sayOwner('确认');
  assert.deepEqual(closedWindows, [42]);
  assert.equal(a.body.driver.session.bot.currentWindow, null);
  assert.equal(a.digCheck(halfB).allowed, false);
  assert.equal(a.useChestCheck(halfB, halfA).allowed, false);

  // Confirm private chest on singlePos -> world_get & recall return []
  const p2 = await a.mem({ action: 'protection', op: 'propose_private_chest', player: PLAYER, pos: singlePos, label: 'priv-single' });
  assert.equal(p2.status, 'pending');
  a.sayOwner('确认');
  assert.deepEqual((await a.mem({ action: 'world_get' })).containers, []);
  const recalled = await a.mem({ action: 'recall', scope: 'world', query: 'diamond' });
  assert.deepEqual(recalled.world.containers, []);

  // Late container_observed (including delayed loadWorld resolution) must NOT re-populate private chest
  a.core.onContainerObserved({
    epoch: a.core.epoch,
    dimension: DIM,
    pos: halfB,
    partnerPos: halfA,
    containerType: 'chest',
    slots: [{ name: 'diamond', count: 3, slot: 0 }],
  });
  let resolveSlowLoad;
  let slowUsed = false;
  const origLoadWorld = a.core.memoryStore.loadWorld.bind(a.core.memoryStore);
  a.core.memoryStore.loadWorld = (...args) => {
    if (!slowUsed) {
      slowUsed = true;
      return new Promise((resolve) => { resolveSlowLoad = resolve; });
    }
    return origLoadWorld(...args);
  };
  a.core.onContainerObserved({
    epoch: a.core.epoch,
    dimension: DIM,
    pos: { x: 110, y: 64, z: 200 },
    containerType: 'chest',
    slots: [{ name: 'gold_ingot', count: 5, slot: 0 }],
  });
  // Mark (110,64,200) private BEFORE the async loadWorld finishes
  const p3 = await a.mem({ action: 'protection', op: 'propose_private_chest', player: PLAYER, pos: { x: 110, y: 64, z: 200 }, label: 'priv-race' });
  assert.equal(p3.status, 'pending');
  a.sayOwner('确认');
  resolveSlowLoad();
  await new Promise((r) => setTimeout(r, 20));
  a.core.memoryStore.loadWorld = origLoadWorld;
  assert.deepEqual((await a.mem({ action: 'world_get' })).containers, []);
});

test('corrupt protection JSON and non-object JSON fail closed across dig, chest use, and world_get without wiping file, while self_item and stop remain available', async (t) => {
  const dir = makeTempDir(t);
  const a = await createRig(t, { dir });
  const protScope = a.core._activeProtectionWorldScope('local');
  assert.equal(protScope.verified, true);
  await a.close();

  const protDir = join(dir, 'protections');
  mkdirSync(protDir, { recursive: true });
  const protFile = join(protDir, protectionFileName(protScope.worldKey));
  const corruptPayload = '{"zones": [BROKEN_JSON';
  writeFileSync(protFile, corruptPayload, 'utf8');

  const b = await createRig(t, {
    dir,
    init: (core) => {
      const legacyKey = `local.seed-${SEED}`;
      core.memoryStore.syncContainerSnapshot({
        worldKey: legacyKey,
        dimension: DIM,
        pos: HOME,
        containerType: 'chest',
        slots: [{ name: 'diamond', count: 1, slot: 0 }],
        updatedAt: Date.now(),
      });
    },
  });

  assert.deepEqual(b.policy.getProtectionState(), { state: 'error', reason: b.policy.getProtectionState().reason });
  const digV = b.digCheck();
  assert.equal(digV.allowed, false);
  assert.equal(digV.code, 'POLICY_DENIED');
  assert.equal(digV.reasonCode, 'world_protection_unavailable');

  const chestV = b.useChestCheck();
  assert.equal(chestV.allowed, false);
  assert.equal(chestV.code, 'POLICY_DENIED');
  assert.equal(chestV.reasonCode, 'world_protection_unavailable');

  // Self-item gesture and stop remain available; world_get filters out containers (fail-closed)
  assert.equal(b.useSelfCheck().allowed, true);
  const wg = await b.mem({ action: 'world_get' });
  assert.deepEqual(wg.containers, []);
  const stopRes = await b.core.call('stop', {});
  assert.ok(stopRes.state === 'stopped' || stopRes.state === 'stopping');

  // protection(list) reports protection_status='error' and does NOT silently overwrite corrupt file
  const listed = await b.mem({ action: 'protection', op: 'list' });
  assert.equal(listed.protection_status, 'error');
  assert.equal(readFileSync(protFile, 'utf8'), corruptPayload);
  await b.close();

  // Non-object JSON root ("null" / "[]") also fails closed
  const store = new WorldProtectionStore({ dir });
  writeFileSync(protFile, '[]', 'utf8');
  await store.loadWorld(protScope.worldKey);
  assert.equal(store.getWorldLoadStatus(protScope.worldKey).status, 'error');
});

test('delayed loadWorld fails closed while loading, blocks stale epoch completion, and ambiguous world fails closed', async (t) => {
  const dir = makeTempDir(t);
  let releaseLoad;
  let loadCalls = 0;
  let digDuringSpawn = null;
  const rigA = await createRig(t, {
    dir,
    autoConnect: false,
    init: (core, body) => {
      const origLoad = core.worldProtectionStore.loadWorld.bind(core.worldProtectionStore);
      core.worldProtectionStore.loadWorld = (wk) => {
        loadCalls++;
        if (loadCalls === 1) {
          return new Promise((resolve) => {
            releaseLoad = async () => {
              resolve(await origLoad(wk));
            };
          });
        }
        return origLoad(wk);
      };
      body.waitForSpawn = async () => {
        digDuringSpawn = rigA.digCheck();
        // Bump epoch mid-spawn to simulate disconnect/reconnect superseding the first connect
        if (core.epoch === 1) {
          void core.call('disconnect', {}).catch(() => {});
        }
      };
    },
  });

  // First connect gets superseded during SPAWNING; while loading, dig MUST be denied
  await assert.rejects(rigA.core.call('connect', { profile: 'local' }));
  assert.equal(digDuringSpawn.allowed, false);
  assert.equal(digDuringSpawn.reasonCode, 'world_protection_unavailable');
  await releaseLoad();
  await new Promise((r) => setTimeout(r, 15));

  // Ambiguous world identity fails closed
  const ambRig = await createRig(t, { dir, ambiguous: true });
  assert.equal(ambRig.policy.getProtectionState().state, 'ambiguous');
  const ambDig = ambRig.digCheck();
  assert.equal(ambDig.allowed, false);
  assert.equal(ambDig.reasonCode, 'world_protection_unavailable');
  assert.deepEqual((await ambRig.mem({ action: 'world_get' })).containers, []);
});

test('positive controls: public facility inside zone, fixed worldKey, and new ENOENT world allow expected actions', async (t) => {
  const dir = makeTempDir(t);
  // New world with no protection file (ENOENT) starts ready and allows normal ops
  const fresh = await createRig(t, { dir });
  assert.equal(fresh.policy.getProtectionState().state, 'ready');
  assert.equal(fresh.digCheck().allowed, true);

  // Confirm zone + public chest facility; restart with fixedWorld and verify facility works while zone dig is denied
  const fixedDir = makeTempDir(t);
  const pubChest = { x: 102, y: 64, z: 200 };
  const f1 = await createRig(t, { dir: fixedDir, fixedWorld: 'fixed-save' });
  await f1.mem({ action: 'protection', op: 'propose', player: PLAYER, label: 'base', pos: HOME, meta: { radius: 4, down: 2, up: 5 } });
  f1.sayOwner('确认');
  await f1.mem({ action: 'protection', op: 'propose_facility', player: PLAYER, label: '公用箱', pos: pubChest, kind: 'storage' });
  f1.sayOwner('确认');
  await f1.close();

  const f2 = await createRig(t, { dir: fixedDir, fixedWorld: 'fixed-save' });
  assert.equal(f2.policy.getProtectionState().state, 'ready');
  assert.equal(f2.digCheck(HOME).allowed, false);
  assert.equal(f2.useChestCheck(pubChest).allowed, true, 'named public storage facility remains usable after restart');
});

test('N01: cross-profile list/world_get/recall and delayed read racing reconnect never mutate active policy or leak snapshots', async (t) => {
  const dir = makeTempDir(t);
  let now = 200_000;
  const policy = new BlockWritePolicy();
  const navPolicy = new BlockWritePolicy();
  const body = new FakeBodyAdapter({ position: { ...HOME }, blockPolicy: policy });
  const closedWindows = [];
  const win = { id: 9, type: 'minecraft:generic_9x3', slots: [] };
  const bot = { currentWindow: win, game: { dimension: DIM } };
  body.driver = {
    blockPolicy: policy,
    navigationPort: { blockPolicy: navPolicy, profile: 'local' },
    session: { bot, lastOpenedContainer: { epoch: 1, dimension: DIM, pos: { x: 130, y: 64, z: 200 }, block: 'chest', windowId: 9 } },
    closeWindowSafely: (_s, b, w) => { closedWindows.push(w.id); if (b.currentWindow === w) b.currentWindow = null; return true; },
  };
  body.queryContainerMemory = () => ([{
    dimension: DIM, canonicalPos: { x: 130, y: 64, z: 200 }, containerType: 'chest',
    slots: [{ slot: 0, name: 'netherite_ingot', count: 4 }], updatedAt: now,
  }]);
  const core = new DaemonCore({
    body, clock: () => now, eventLog: new EventLog({ clock: () => now }),
    owners: new OwnerRegistry({ owners: [PLAYER], authMode: 'offline' }),
    profiles: ['local', 'other'],
    profileMeta: new Map([['local', { worldKey: 'world-a' }], ['other', { worldKey: 'world-b' }]]),
    memoryDir: dir, tracePath: null, metricsPath: null, ambientChat: false,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });
  await core.call('memory', { action: 'protection', op: 'propose', player: PLAYER, label: 'base-a', pos: HOME, meta: { radius: 2, down: 2, up: 2 } });
  body.emit('chat', { epoch: core.epoch, name: PLAYER, text: '确认' });
  await core.worldProtectionStore.loadWorld('world-b');
  await core.worldProtectionStore.upsertPrivateChestSync('world-b', {
    id: 'priv-b', worldKey: 'world-b', dimension: DIM, label: 'b-secret', pos: { x: 10, y: 64, z: 10 },
  }).persist;
  await core.memoryStore.load({ worldKey: 'world-b', profile: 'other' });
  core.memoryStore.syncContainerSnapshot({ worldKey: 'world-b', dimension: DIM, pos: { x: 10, y: 64, z: 10 }, containerType: 'chest', slots: [{ name: 'diamond', count: 7, slot: 0 }], updatedAt: now });
  core.memoryStore.syncContainerSnapshot({ worldKey: 'world-b', dimension: DIM, pos: { x: 20, y: 64, z: 10 }, containerType: 'chest', slots: [{ name: 'coal', count: 12, slot: 0 }], updatedAt: now });

  const [revBefore, navRevBefore] = [policy.revision, navPolicy.revision];
  const otherList = await core.call('memory', { action: 'protection', op: 'list', profile: 'other' });
  assert.equal(otherList.worldKey, 'world-b');
  assert.equal(otherList.privateChests.length, 1);
  assert.deepEqual([policy.revision, navPolicy.revision, closedWindows], [revBefore, navRevBefore, []]);
  assert.equal(policy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: DIM, pos: HOME, isTargetEmpty: false }).allowed, false);
  assert.equal(navPolicy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: DIM, pos: HOME, isTargetEmpty: false }).allowed, false);
  const otherWg = await core.call('memory', { action: 'world_get', profile: 'other' });
  assert.deepEqual(otherWg.containers.map((c) => c.pos.x), [20]);
  assert.deepEqual((await core.call('memory', { action: 'recall', profile: 'other', scope: 'world', query: 'diamond' })).world.containers, []);
  assert.equal((await core.call('memory', { action: 'protection', op: 'list', profile: 'local' })).zones.length, 1);
  assert.equal(policy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: DIM, pos: { x: 200, y: 64, z: 200 }, isTargetEmpty: false }).allowed, true);

  const origLoadWorld = core.worldProtectionStore.loadWorld.bind(core.worldProtectionStore);
  let releaseOther;
  core.worldProtectionStore.loadWorld = (wk) => (wk === 'world-b' ? new Promise((r) => { releaseOther = async () => r(await origLoadWorld(wk)); }) : origLoadWorld(wk));
  const pendingRead = core.call('memory', { action: 'protection', op: 'list', profile: 'other' });
  await core.call('disconnect', {});
  await core.call('connect', { profile: 'local' });
  await releaseOther();
  await pendingRead;
  core.worldProtectionStore.loadWorld = origLoadWorld;
  assert.equal(policy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: DIM, pos: HOME, isTargetEmpty: false }).allowed, false);
  assert.equal(navPolicy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: DIM, pos: HOME, isTargetEmpty: false }).allowed, false);
});

test('N02 & N03: corrupt protection shapes fail closed before list and stay preserved across proposals, confirms, store upserts, and restart', async (t) => {
  const dir = makeTempDir(t);
  const setupRig = await createRig(t, { dir });
  const protScope = setupRig.core._activeProtectionWorldScope('local');
  const pubChest = { x: 102, y: 64, z: 200 };
  await setupRig.mem({ action: 'protection', op: 'propose', player: PLAYER, label: 'base', pos: HOME, meta: { radius: 4, down: 2, up: 5 } });
  setupRig.sayOwner('确认');
  await setupRig.mem({ action: 'protection', op: 'propose_facility', player: PLAYER, label: '公用箱', pos: pubChest, kind: 'storage' });
  setupRig.sayOwner('确认');
  await setupRig.mem({ action: 'protection', op: 'propose_private_chest', player: PLAYER, label: '私密箱', pos: { x: 103, y: 64, z: 200 } });
  setupRig.sayOwner('确认');
  await setupRig.close();

  const protFile = join(dir, 'protections', protectionFileName(protScope.worldKey));
  const validDoc = JSON.parse(readFileSync(protFile, 'utf8'));
  writeFileSync(protFile, JSON.stringify({ worldKey: protScope.worldKey, zones: [validDoc.zones[0]] }), 'utf8');
  const legacyRig = await createRig(t, { dir });
  assert.equal(legacyRig.policy.getProtectionState().state, 'ready');
  assert.equal(legacyRig.digCheck(HOME).allowed, false);
  await legacyRig.close();

  const vectors = [
    (d) => { d.zones[0].min = null; delete d.zones[0].center; },
    (d) => { d.facilities[0].pos = null; },
    (d) => { d.privateChests[0].partnerPos = 'bad-partner'; },
    (d) => { d.zones = { bad: true }; },
    (d) => { d.schemaVersion = 999; },
    (d) => { d.worldKey = 'wrong-world'; },
    () => '{"zones": [broken',
  ];
  for (const mutate of vectors) {
    const cloned = structuredClone(validDoc);
    const out = mutate(cloned);
    const broken = typeof out === 'string' ? out : JSON.stringify(cloned);
    writeFileSync(protFile, broken, 'utf8');
    const rig = await createRig(t, { dir });
    assert.equal(rig.policy.getProtectionState().state, 'error');
    assert.equal(rig.digCheck(HOME).reasonCode, 'world_protection_unavailable');
    assert.equal(rig.useChestCheck(pubChest).reasonCode, 'world_protection_unavailable');
    assert.equal(rig.useSelfCheck().allowed, true);
    assert.equal((await rig.mem({ action: 'protection', op: 'propose', player: PLAYER, pos: { x: 20, y: 64, z: 20 }, meta: { radius: 2, down: 2, up: 2 } })).status, 'blocked');
    assert.equal((await rig.mem({ action: 'protection', op: 'propose_facility', player: PLAYER, pos: { x: 22, y: 64, z: 20 }, kind: 'storage' })).status, 'blocked');
    assert.equal((await rig.mem({ action: 'protection', op: 'propose_private_chest', player: PLAYER, pos: { x: 23, y: 64, z: 20 } })).status, 'blocked');
    assert.equal((await rig.mem({ action: 'mark_landmark', id: 'home', kind: 'home', pos: HOME, meta: { radius: 2, down: 2, up: 2 }, player: PLAYER })).protection_proposal?.status, 'blocked');
    rig.sayOwner('把 (0,64,0) 到 (4,68,4) 设为保护区');
    rig.sayOwner('确认');
    assert.throws(() => rig.core.worldProtectionStore.upsertZoneSync(protScope.worldKey, validDoc.zones[0]), { code: 'POLICY_DENIED' });
    assert.throws(() => rig.core.worldProtectionStore.upsertFacilitySync(protScope.worldKey, validDoc.facilities[0]), { code: 'POLICY_DENIED' });
    assert.throws(() => rig.core.worldProtectionStore.upsertPrivateChestSync(protScope.worldKey, validDoc.privateChests[0]), { code: 'POLICY_DENIED' });
    await rig.close();
    assert.equal(readFileSync(protFile, 'utf8'), broken);
    const restarted = await createRig(t, { dir });
    assert.equal(restarted.policy.getProtectionState().state, 'error');
    assert.equal(restarted.digCheck(HOME).allowed, false);
    await restarted.close();
  }
});

test('write failure rollback: rename failure preserves file, emits no confirmed outcome, and withholds new facility grants', async (t) => {
  const dir = makeTempDir(t);
  const rig = await createRig(t, { dir });
  const protScope = rig.core._activeProtectionWorldScope('local');
  await rig.mem({ action: 'protection', op: 'propose', player: PLAYER, label: 'base', pos: HOME, meta: { radius: 4, down: 2, up: 5 } });
  rig.sayOwner('确认');
  await rig.core.worldProtectionStore.flush();
  const protFile = join(dir, 'protections', protectionFileName(protScope.worldKey));
  const initialSaved = readFileSync(protFile, 'utf8');

  rig.core.worldProtectionStore.fsOps.rename = async () => { throw new Error('ENOSPC: simulated rename failure'); };
  const pubPos = { x: 101, y: 64, z: 200 };
  const facProp = await rig.mem({ action: 'protection', op: 'propose_facility', player: PLAYER, label: '失败公用箱', pos: pubPos, kind: 'storage' });
  assert.equal(facProp.status, 'pending');
  rig.sayOwner('确认');
  const flushRes = await rig.core.worldProtectionStore.flush();
  assert.equal(flushRes.ok, false);
  assert.equal(rig.core.events.rows.some((r) => r.event.type === 'proposal_resolved' && r.event.outcome === 'confirmed' && r.event.proposal_id === facProp.proposal_id), false);
  assert.equal(rig.core.events.rows.some((r) => r.event.type === 'proposal_resolved' && r.event.outcome === 'error' && r.event.reason === 'persistence_failed'), true);
  assert.equal(rig.policy.getPublicFacilities().length, 0);
  assert.equal(rig.useChestCheck(pubPos).allowed, false);
  assert.equal(rig.digCheck(HOME).allowed, false);
  assert.equal(readFileSync(protFile, 'utf8'), initialSaved);
});
