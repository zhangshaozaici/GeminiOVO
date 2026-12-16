import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CommandPolicy, OwnerRegistry } from '#dist/policy/index.js';
import { checkAmbienceEvents } from '#dist/body/reflex/reflex-sampling.js';
import {
  DaemonCore,
  EventLog,
  SharedMemoryStore,
  classifySharedMemoryProvenance,
  collectPresentBoundOwners,
  resolveWorldIdentity,
} from '#dist/daemon/index.js';
import { formatFacilityProposalRecap, formatPrivateChestProposalRecap, formatRelativeProtectionRecap } from '#dist/daemon/world-protection-store.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const ALEX_UUID = '11111111-2222-3333-4444-555555555555';
const STEVE_UUID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const OTHER_UUID = '99999999-8888-7777-6666-555555555555';

function withTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Track C P0-1 & P1-6: general gameplay say allows protection recaps, progress reports & dates while blocking explicit coordinates and secret leaks', async (t) => {
  const memDir = withTempDir(t, 'gemini-ovo-c-say-');
  let now = 100_000;
  const body = new FakeBodyAdapter({ position: { x: 0, y: 64, z: 0 } });
  body.getWorldIdentity = () => ({ hashedSeed: '1111222233334444', lanMotd: 'Co-op', spawnPos: { x: 0, y: 64, z: 0 }, ambiguous: false });
  const core = new DaemonCore({
    body,
    runner: { start: () => ({ done: Promise.resolve({ state: 'ok', effects: 'confirmed' }), stop: () => {} }) },
    clock: () => now,
    commandPolicy: new CommandPolicy({ clock: () => now }),
    owners: new OwnerRegistry({ owners: [{ name: 'Alex', uuid: ALEX_UUID }], authMode: 'offline' }),
    memoryDir: memDir,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const allowedGameplayLines = [
    formatRelativeProtectionRecap({
      label: '家', mode: 'center', min: { x: -12, y: 59, z: -12 }, max: { x: 12, y: 74, z: 12 },
      center: { x: 0, y: 64, z: 0 }, radiusX: 12, radiusZ: 12, down: 5, up: 10, facilities: ['公用箱', '熔炉'],
    }),
    formatFacilityProposalRecap('公用箱', 'storage'),
    formatPrivateChestProposalRecap('我的宝箱', true),
    '采完啦，一共拿到64个粗铁',
    '还差24个粗铁，继续下矿',
    '铁烧好了，取到16个铁锭',
    '背包满了，附近没有可用箱子卸货',
    '我先顺手帮你整理一下公用箱',
    '熔炉里燃料不够了',
    '我还没记你家坐标，家在哪呀？',
    '家里在烧铁，我去看看',
    '2026/12/15 一起玩得很开心',
  ];
  for (let i = 0; i < allowedGameplayLines.length; i++) {
    now += 2_000;
    const res = await core.call('say', { text: allowedGameplayLines[i], request_id: `ok-say-${i}` });
    assert.equal(res.sent, true, `legitimate gameplay say must succeed: ${allowedGameplayLines[i]}`);
  }

  const blockedCoordOrSecretLines = [
    '营地在 X 120 Y 64 Z -30 附近',
    '矿洞在 120, -30 附近',
    '去东边 x120 z-30 找我',
    '我家在 x=120, y=64, z=-30',
    '悄悄话别告诉别人',
  ];
  for (let i = 0; i < blockedCoordOrSecretLines.length; i++) {
    now += 2_000;
    await assert.rejects(
      core.call('say', { text: blockedCoordOrSecretLines[i], request_id: `bad-say-${i}` }),
      { code: 'POLICY_DENIED' },
      `must block coordinate/secret leak: ${blockedCoordOrSecretLines[i]}`,
    );
  }
});

test('Track C P0-2 & P2-3: collectPresentBoundOwners works via listOnlinePlayers in microsoft & >16-block offline mode; offline OwnerRegistry checks explicit UUID mismatch', () => {
  const msOwners = new OwnerRegistry({
    authMode: 'microsoft',
    owners: [{ name: 'Alex', uuid: ALEX_UUID }, { name: 'Steve', uuid: STEVE_UUID }],
  });
  // MineflayerAdapter-shaped body: no `.entities`, `snapshot().nearby` omits uuid and only sees <=16 blocks,
  // while `listOnlinePlayers()` exposes server-wide online roster with uuid.
  const adapterShapedBody = {
    snapshot: () => ({ nearby: [{ id: 1, name: 'Alex', type: 'player', distance: 3, pos: { x: 3, y: 64, z: 0 } }] }),
    listOnlinePlayers: () => [
      { name: 'Alex', username: 'Alex', uuid: ALEX_UUID, type: 'player' },
      { name: 'Steve', username: 'Steve', uuid: STEVE_UUID, type: 'player' },
    ],
  };
  const presentMs = collectPresentBoundOwners(adapterShapedBody, msOwners);
  assert.equal(presentMs.length, 2, 'must detect both Microsoft bound owners via listOnlinePlayers');

  const offOwners = new OwnerRegistry({
    authMode: 'offline',
    owners: [{ name: 'Alex', uuid: ALEX_UUID }, { name: 'Steve', uuid: STEVE_UUID }],
  });
  const presentOff = collectPresentBoundOwners(adapterShapedBody, offOwners);
  assert.equal(presentOff.length, 2, 'must detect >16-block offline owner via server-wide listOnlinePlayers');

  // P2-3: offline mode rejects conflicting non-null UUID
  const mismatch = offOwners.resolveOwnerIdentity({ name: 'Alex', uuid: OTHER_UUID });
  assert.equal(mismatch.status, 'unknown');
  assert.equal(offOwners.isOwner({ name: 'Alex', uuid: OTHER_UUID }), false);
});

test('Track C P0-3, P1-4, P1-5, P2-1: proactive/plain/multi-snippet say re-verification, death keeps session dedup, manual topic omits pos, chat double-handling fixed', async (t) => {
  const memDir = withTempDir(t, 'gemini-ovo-c-guards-');
  let now = 1_000_000;
  let worldSeed = '1111222233334444';
  const onlinePlayers = [{ name: 'Alex', username: 'Alex', uuid: ALEX_UUID, type: 'player' }];
  const body = new FakeBodyAdapter({ position: { x: 20, y: 64, z: 20 } });
  body.getWorldFingerprint = () => worldSeed;
  body.getWorldIdentity = () => ({ hashedSeed: worldSeed, lanMotd: 'Co-op', spawnPos: { x: 0, y: 64, z: 0 }, ambiguous: false });
  body.listOnlinePlayers = () => [...onlinePlayers];

  const owners = new OwnerRegistry({
    authMode: 'offline',
    owners: [{ name: 'Alex', uuid: ALEX_UUID }, { name: 'Steve', uuid: STEVE_UUID }],
  });
  const core = new DaemonCore({
    body,
    runner: { start: () => ({ done: Promise.resolve({ state: 'ok', effects: 'confirmed' }), stop: () => {} }) },
    eventLog: new EventLog({ clock: () => now }),
    clock: () => now,
    owners,
    memoryDir: memDir,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // Store 2 memories for Alex at (20,64,20)
  await core.call('memory', {
    action: 'remember', scope: 'shared', player: 'Alex', id: 'mem-bridge',
    text: '上次咱俩在木桥上被雨淋成了落汤鸡', tags: ['木桥', '下雨'], pos: { x: 20, y: 64, z: 20 }, dimension: 'overworld',
  });
  await core.call('memory', {
    action: 'remember', scope: 'shared', player: 'Alex', id: 'mem-firework',
    text: '上次在灯塔顶端放烟花真好看', tags: ['灯塔', '烟花'], pos: { x: 100, y: 80, z: 100 }, dimension: 'overworld',
  });
  await core.call('memory', {
    action: 'remember', scope: 'shared', player: 'Alex', id: 'mem-firework-2',
    text: '灯塔那晚的烟花特别亮', tags: ['灯塔', '烟花'], pos: { x: 102, y: 80, z: 100 }, dimension: 'overworld',
  });

  // P1-5: Standing at (20,64,20) (the bridge), asking about an unrelated topic MUST NOT attach mem-bridge!
  body.playerChat('Alex', '你还记得火山熔岩吗？');
  const volcanoQ = core.events.rows.findLast((r) => r.event.type === 'query')?.event;
  assert.equal(volcanoQ?.memory_recall?.snippets?.length ?? 0, 0, 'unrelated nearby memory must not OR-match topic query');

  // P0-3a: Multi-snippet manual recall -> forgetting ONE of two snippets blocks say reply!
  body.playerChat('Alex', '你还记得灯塔烟花吗？');
  const fwQ = core.events.rows.findLast((r) => r.event.type === 'query')?.event;
  assert.equal(fwQ?.memory_recall?.snippets?.length, 2);
  await core.call('memory', { action: 'forget', scope: 'shared', player: 'Alex', id: 'mem-firework' });
  await assert.rejects(
    core.call('say', { text: '你说过：上次在灯塔顶端放烟花真好看', reply_to: fwQ.seq, request_id: 'say-partial-forgot' }),
    { code: 'POLICY_DENIED' },
  );

  // P0-3b: Proactive world_moment(memory_recall) + plain recall-prefixed say without reply_to blocked after forget or Steve arrival!
  const proRes = core.sharedMemoryRecall.evaluateProactiveRecall({ trigger: 'location', pos: { x: 20, y: 64, z: 20 }, dimension: 'overworld', speak: false });
  assert.equal(proRes.emitted, true);
  // Second owner Steve arrives
  onlinePlayers.push({ name: 'Steve', username: 'Steve', uuid: STEVE_UUID, type: 'player' });
  await assert.rejects(
    core.call('say', { text: '你说过：上次咱俩在木桥上被雨淋成了落汤鸡', reply_to: proRes.eventSeq, request_id: 'say-wm-multi' }),
    { code: 'POLICY_DENIED' },
  );
  await assert.rejects(
    core.call('say', { text: '你说过：上次咱俩在木桥上被雨淋成了落汤鸡', request_id: 'say-plain-multi' }),
    { code: 'POLICY_DENIED' },
  );
  onlinePlayers.pop();

  // P1-4: In-session death lifecycle MUST NOT clear recalledIdsThisSession (mem-bridge must not re-recall after 31m)
  body.emit('lifecycle', { epoch: core.epoch, type: 'death', pos: { x: 20, y: 64, z: 20 } });
  now += 31 * 60 * 1000;
  // Re-enter READY after respawn
  body.emit('readiness', { epoch: core.epoch, state: 'ready/available' });
  const afterDeath = core.sharedMemoryRecall.evaluateProactiveRecall({ trigger: 'location', pos: { x: 20, y: 64, z: 20 }, dimension: 'overworld', speak: false });
  assert.equal(afterDeath.emitted, false, 'in-session death must not wipe same-session recalledIdsThisSession');

  // P2-1: "记一下家址，半径10格高10格" must NOT double-save into shared memory; "清除关于木桥的记忆" must NOT set directive yield!
  body.playerChat('Alex', '记一下家址，半径10格高10格');
  const homeQ = core.events.rows.findLast((r) => r.event.type === 'query')?.event;
  assert.equal(homeQ?.memory_action, undefined, 'home-marking proposal chat must not double-save as shared memory');

  body.playerChat('Alex', '清除关于木桥的记忆');
  const forgetQ = core.events.rows.findLast((r) => r.event.type === 'query')?.event;
  assert.equal(forgetQ?.owner_intent, undefined, 'memory forget chat must not trigger foreground directive yield');
});

test('Track C P1-1, P1-2, P1-3, P2-4: live location ambience producer, world-identity conflicts, fail-closed provenance, and 组/eviction flags', async (t) => {
  // P1-1: checkAmbienceEvents emits 'location' environment event after movement across 8-block cells
  const emitted = [];
  const ambSession = { dimension: 'overworld', ambience: { weather: 'clear', weatherAt: 0, dayPhase: 'day', dayPhaseAt: 0, ownersInside: new Map(), ownerNearAt: 0, tickCount: 0 } };
  const mockBot = { entity: { position: { x: 0, y: 64, z: 0 } }, game: { dimension: 'overworld' }, time: { timeOfDay: 1000 }, entities: {}, players: {} };
  checkAmbienceEvents({}, ambSession, mockBot, 10_000, (type, payload) => emitted.push({ type, payload }));
  assert.equal(emitted.filter((e) => e.payload?.type === 'location').length, 0, 'initial baseline tick must not emit revisit');
  mockBot.entity.position = { x: 32, y: 64, z: 0 };
  checkAmbienceEvents({}, ambSession, mockBot, 20_000, (type, payload) => emitted.push({ type, payload }));
  assert.equal(emitted.filter((e) => e.payload?.type === 'location').length, 1, 'moving into new cell must emit live location event');

  // P1-2: resolveWorldIdentity detects conflict against explicitWorldKey and lanMotd even when spawnPos is present
  const explicitConflict = resolveWorldIdentity({
    profile: 'local', host: '127.0.0.1', port: 'auto-lan', worldSeedHex: '1111222233334444', spawnPos: { x: 0, y: 64, z: 0 },
    knownWorlds: [{ scopeKey: 'explicit:save-a', seedHex: '1111222233334444', host: '127.0.0.1', port: 'auto-lan', spawnPos: { x: 0, y: 64, z: 0 }, explicitWorldKey: 'save-a' }],
  });
  assert.equal(explicitConflict.confidence, 'ambiguous');
  const motdConflict = resolveWorldIdentity({
    profile: 'local', host: '127.0.0.1', port: '25565', worldSeedHex: '1111222233334444', lanMotd: null, spawnPos: { x: 0, y: 64, z: 0 },
    knownWorlds: [{ scopeKey: 'local.seed-1111222233334444.m-abcd.sp-0_64_0', seedHex: '1111222233334444', host: '127.0.0.1', port: 'auto-lan', lanMotd: 'alex - survival', spawnPos: { x: 0, y: 64, z: 0 } }],
  });
  assert.equal(motdConflict.confidence, 'ambiguous');

  // P1-3: evidenceMatchesOwner fails closed without participant identity; manual overwrite with new text resets shared_experience
  const noOwnerProv = classifySharedMemoryProvenance(
    { kind: 'owner_gift', verified: true, server_confirmed: true, proof_id: 'p-no-owner' },
    { ownerKey: 'name:alex', ownerName: 'Alex' },
  );
  assert.equal(noOwnerProv.source, 'owner_told');
  assert.equal(noOwnerProv.verifiedCoParticipation, false);

  const store = new SharedMemoryStore({ dir: withTempDir(t, 'gemini-ovo-c-store-'), curatedLimit: 2 });
  const scope = 'explicit:test-w';
  store.saveManualSync({
    worldScopeKey: scope, ownerKey: 'name:alex', ownerName: 'Alex', id: 'm1', text: 'Alex送了我面包',
    evidence: { kind: 'owner_gift', verified: true, server_confirmed: true, ownerKey: 'name:alex', proof_id: 'gift-1' },
  });
  const overwritten = store.saveManualSync({
    worldScopeKey: scope, ownerKey: 'name:alex', ownerName: 'Alex', id: 'm1', text: '我建了整座城堡', evidence: null,
  });
  assert.equal(overwritten.ok, true);
  assert.equal(overwritten.entry.source, 'owner_told', 'overwriting with new unverified text must reset provenance to owner_told');

  // P2-4: low-priority entry immediately evicted by curatedLimit returns skipped:true, reason:'evicted_by_priority_cap'
  store.recordCuratedSync({
    worldScopeKey: scope, ownerKey: 'name:alex', id: 'c1', text: '高优1', meta: { priority: 2 },
    evidence: { kind: 'owner_gift', verified: true, server_confirmed: true, ownerKey: 'name:alex', proof_id: 'p1' },
  });
  store.recordCuratedSync({
    worldScopeKey: scope, ownerKey: 'name:alex', id: 'c2', text: '高优2', meta: { priority: 2 },
    evidence: { kind: 'owner_gift', verified: true, server_confirmed: true, ownerKey: 'name:alex', proof_id: 'p2' },
  });
  const evicted = store.recordCuratedSync({
    worldScopeKey: scope, ownerKey: 'name:alex', id: 'c3', text: '低优3', meta: { priority: 1 },
    evidence: { kind: 'owner_gift', verified: true, server_confirmed: true, ownerKey: 'name:alex', proof_id: 'p3' },
  });
  assert.equal(evicted.skipped, true);
  assert.equal(evicted.reason, 'evicted_by_priority_cap');
});
