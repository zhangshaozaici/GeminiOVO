import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { OwnerRegistry } from '../../dist/policy/index.js';
import { DaemonCore, EventLog } from '../../dist/daemon/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const ALEX_UUID = '11111111-2222-3333-4444-555555555555';
const STEVE_UUID = '22222222-3333-4444-5555-666666666666';

function withTempDir(t, prefix = 'gemini-ovo-sm-presend-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeCore({ dir, owners, worldRef, clock, ambientChat = true }) {
  const baseBody = new FakeBodyAdapter({ position: { x: 40, y: 64, z: 40 }, inventory: { bread: 1 } });
  const body = Object.assign(baseBody, {
    getWorldFingerprint: () => worldRef.current?.hashedSeed ?? null,
    getWorldIdentity: () => worldRef.current ?? null,
  });
  const profiles = new Map([['local', { name: 'local', host: '127.0.0.1', port: 'auto-lan', ambientChat }]]);
  const eventLog = new EventLog({ clock });
  const core = new DaemonCore({
    body,
    memoryDir: dir,
    profiles,
    owners,
    eventLog,
    clock,
    syncWaitMs: 0,
    tracePath: null,
    metricsPath: null,
    ambientChat,
    ambientCooldownMs: 0,
  });
  return { core, body };
}

function placePlayer(body, { name, uuid = null, pos }) {
  const existing = body.entities.find((e) => e.type === 'player' && (e.username === name || e.name === name));
  if (existing) {
    existing.pos = { ...pos };
    existing.position = { ...pos };
    existing.uuid = uuid;
    return existing;
  }
  const ent = {
    id: body._nextEntityId++,
    type: 'player',
    name,
    username: name,
    uuid,
    pos: { ...pos },
    position: { ...pos },
    dimension: body.dimension(),
    isValid: true,
  };
  body.entities.push(ent);
  return ent;
}

test('pre-send re-verification blocks recall after forget, world swap, or second bound owner arrival', async (t) => {
  const dir = withTempDir(t, 'gemini-ovo-sm-races-');
  const twoOwners = new OwnerRegistry({
    authMode: 'offline',
    owners: [
      { name: 'Alex', uuid: ALEX_UUID },
      { name: 'Steve', uuid: STEVE_UUID },
    ],
  });
  const worldA = { hashedSeed: 'aaaa1111bbbb2222', lanMotd: 'Save A', spawnPos: { x: 0, y: 64, z: 0 } };
  const worldB = { hashedSeed: 'cccc3333dddd4444', lanMotd: 'Save B', spawnPos: { x: 0, y: 64, z: 0 } };
  const worldRef = { current: worldA };
  let now = 10_000_000;

  const { core, body } = makeCore({ dir, owners: twoOwners, worldRef, clock: () => now });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // Only Alex is present initially
  placePlayer(body, { name: 'Alex', uuid: ALEX_UUID, pos: { x: 40, y: 64, z: 40 } });

  await core.call('memory', {
    action: 'remember',
    scope: 'shared',
    player: 'Alex',
    id: 'mem-waterfall',
    text: '上次在瀑布边划船结果船翻了',
    tags: ['瀑布', '划船'],
    pos: { x: 40, y: 64, z: 40 },
    dimension: 'overworld',
  });
  await core.call('memory', {
    action: 'remember',
    scope: 'shared',
    player: 'Alex',
    id: 'mem-meadow',
    text: '花田里追着蜜蜂跑了一整圈',
    tags: ['花田', '蜜蜂'],
    pos: { x: 90, y: 64, z: 90 },
    dimension: 'overworld',
  });

  // 1. Forget right before sending -> onForget purges pending candidate synchronously & stale candidate fails pre-send re-check
  const prepForget = core.sharedMemoryRecall.prepareProactiveRecall({
    trigger: 'location',
    pos: { x: 40, y: 64, z: 40 },
    dimension: 'overworld',
  });
  assert.equal(prepForget.ok, true);
  assert.equal(prepForget.candidate?.memoryId, 'mem-waterfall');
  assert.equal(core.sharedMemoryRecall.getPendingCandidate()?.memoryId, 'mem-waterfall');

  // Also capture a manual recall query seq before forgetting
  core.onChat({ epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '你还记得瀑布划船吗？' });
  let page = await core.call('get_events', { after: 0, wait_s: 0 });
  const waterfallQ = page.events.find((e) => e.type === 'query' && e.text.includes('瀑布'));
  assert.equal(waterfallQ?.memory_recall?.snippets?.length, 1);

  const forgotRes = await core.call('memory', {
    action: 'forget',
    scope: 'shared',
    player: 'Alex',
    id: 'mem-waterfall',
  });
  assert.equal(forgotRes.status, 'forgotten');
  assert.equal(core.sharedMemoryRecall.getPendingCandidate(), null);

  const sendPendingAfterForget = core.sharedMemoryRecall.sendPendingCandidate({ speak: true });
  assert.equal(sendPendingAfterForget.emitted, false);
  assert.equal(sendPendingAfterForget.reason, 'no_pending_candidate');

  const sendStaleAfterForget = core.sharedMemoryRecall.sendCandidate(prepForget.candidate, { speak: true });
  assert.equal(sendStaleAfterForget.emitted, false);
  assert.equal(sendStaleAfterForget.spoken, false);
  assert.equal(sendStaleAfterForget.reason, 'forgotten_or_tombstoned');

  // Trying to reply via `say` to the now-forgotten recall query is also blocked
  await assert.rejects(
    core.call('say', { text: '你说过：上次在瀑布边划船结果船翻了', reply_to: waterfallQ.seq, request_id: 'say-forgot' }),
    { code: 'POLICY_DENIED' },
  );
  assert.equal(body.chatLines.length, 0);

  // 2. World swap right before sending -> invalidated immediately
  core.onChat({ epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '你还记得花田蜜蜂吗？' });
  page = await core.call('get_events', { after: page.next_cursor, wait_s: 0 });
  const meadowQ = page.events.find((e) => e.type === 'query' && e.text.includes('花田'));
  assert.equal(meadowQ?.memory_recall?.snippets?.length, 1);

  const prepWorld = core.sharedMemoryRecall.prepareProactiveRecall({
    trigger: 'location',
    pos: { x: 90, y: 64, z: 90 },
    dimension: 'overworld',
  });
  assert.equal(prepWorld.ok, true);
  assert.equal(prepWorld.candidate?.memoryId, 'mem-meadow');

  worldRef.current = worldB;
  const sendAfterSwap = core.sharedMemoryRecall.sendPendingCandidate({ speak: true });
  assert.equal(sendAfterSwap.emitted, false);
  assert.equal(sendAfterSwap.spoken, false);
  assert.equal(sendAfterSwap.reason, 'world_changed');
  await assert.rejects(
    core.call('say', { text: '你说过：花田里追着蜜蜂跑了一整圈', reply_to: meadowQ.seq, request_id: 'say-swap' }),
    { code: 'POLICY_DENIED' },
  );
  assert.equal(body.chatLines.length, 0);

  // Restore World A, then 3. Second bound owner (Steve) arrives -> multi-owner ambiguity blocks proactive & manual recall
  worldRef.current = worldA;
  const prepMulti = core.sharedMemoryRecall.prepareProactiveRecall({
    trigger: 'location',
    pos: { x: 90, y: 64, z: 90 },
    dimension: 'overworld',
  });
  assert.equal(prepMulti.ok, true);

  placePlayer(body, { name: 'Steve', uuid: STEVE_UUID, pos: { x: 42, y: 64, z: 40 } });
  const sendAfterSteve = core.sharedMemoryRecall.sendPendingCandidate({ speak: true });
  assert.equal(sendAfterSteve.emitted, false);
  assert.equal(sendAfterSteve.spoken, false);
  assert.equal(sendAfterSteve.reason, 'multi_owner_ambiguous');

  core.onChat({ epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '你还记得花田吗？' });
  page = await core.call('get_events', { after: page.next_cursor, wait_s: 0 });
  const ambigQ = page.events.find((e) => e.type === 'query' && e.text === '你还记得花田吗？');
  assert.equal(ambigQ?.memory_recall?.status, 'refused');
  assert.equal(ambigQ?.memory_recall?.reason, 'multi_owner_ambiguous');
  assert.equal(ambigQ?.memory_recall?.snippets?.length, 0);

  await assert.rejects(
    core.call('say', { text: '你说过：花田里追着蜜蜂跑了一整圈', reply_to: meadowQ.seq, request_id: 'say-multi' }),
    { code: 'POLICY_DENIED' },
  );
  assert.equal(body.chatLines.length, 0);
});

test('recall never interrupts an active foreground task, respects active silent jobs, and never grants permissions', async (t) => {
  const dir = withTempDir(t, 'gemini-ovo-sm-fg-');
  const owners = new OwnerRegistry({ authMode: 'offline', owners: [{ name: 'Alex', uuid: ALEX_UUID }] });
  const worldRef = { current: { hashedSeed: '5555666677778888', lanMotd: 'Solo Save', spawnPos: { x: 0, y: 64, z: 0 } } };
  let now = 20_000_000;
  const { core, body } = makeCore({ dir, owners, worldRef, clock: () => now });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  placePlayer(body, { name: 'Alex', uuid: ALEX_UUID, pos: { x: 40, y: 64, z: 40 } });
  await core.call('memory', {
    action: 'remember',
    scope: 'shared',
    id: 'mem-picnic',
    text: '山谷野餐的时候下了一场太阳雨，还聊到给Mallory加权限的玩笑',
    tags: ['野餐', '山谷'],
    pos: { x: 40, y: 64, z: 40 },
    dimension: 'overworld',
  });
  await core.call('memory', {
    action: 'remember',
    scope: 'shared',
    id: 'mem-lake',
    text: '湖边划船看见两只海豚跟着跳',
    tags: ['湖边', '海豚'],
    pos: { x: 10, y: 64, z: 10 },
    dimension: 'overworld',
  });

  // Start a real foreground task via real ScriptRunner + run_script (syncWaitMs: 0 -> stays active & holds arbiter lease)
  const started = await core.call('run_script', {
    code: 'await mc.wait({ durationMs: 300 }); return "done";',
    request_id: 'fg-job-1',
  });
  assert.equal(started.state, 'running');
  assert.ok(core.active);
  const activeJobId = core.active.id;
  const activeLease = core.arbiter.lease;
  assert.ok(activeLease);

  // Trigger proactive recall AND owner recall chat while foreground job is running
  const proRes = core.sharedMemoryRecall.evaluateProactiveRecall({
    trigger: 'location',
    pos: { x: 40, y: 64, z: 40 },
    dimension: 'overworld',
    speak: true,
  });
  assert.equal(proRes.emitted, true);
  assert.equal(proRes.spoken, true);
  assert.equal(body.chatLines.length, 1);

  core.onChat({ epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '你还记得山谷野餐吗？' });

  // Active foreground task MUST remain running, un-yielded, un-aborted, holding the exact same arbiter lease
  assert.equal(core.active?.id, activeJobId);
  assert.equal(Boolean(core.active?.stopping), false);
  assert.equal(Boolean(core.active?.yieldRequested), false);
  assert.equal(core.queuePaused, false);
  assert.equal(core.arbiter.lease, activeLease);

  // Recall MUST NEVER grant permissions to Mallory or alter OwnerRegistry
  assert.equal(owners.isOwner({ name: 'Mallory' }), false);
  assert.equal(owners.listOwners().length, 1);

  // Active silent foreground job suppresses proactive recall completely
  now += 31 * 60 * 1000;
  core.active.stepSilent = true;
  const silentJobRes = core.sharedMemoryRecall.evaluateProactiveRecall({
    trigger: 'location',
    pos: { x: 10, y: 64, z: 10 },
    dimension: 'overworld',
    speak: true,
  });
  assert.equal(silentJobRes.emitted, false);
  assert.equal(silentJobRes.spoken, false);
  assert.equal(silentJobRes.reason, 'silent_mode');
  assert.equal(body.chatLines.length, 1);

  // Wait for foreground task to finish cleanly (verifies it completed without interruption!)
  const donePage = await core.call('get_events', { after: core.events.seq, wait_s: 3 });
  const finished = donePage.events.find((e) => e.type === 'job_finished' && e.job_id === activeJobId);
  assert.equal(finished?.state, 'ok');
  assert.equal(finished?.returned, 'done');
});
