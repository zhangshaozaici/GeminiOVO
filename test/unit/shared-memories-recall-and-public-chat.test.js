import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { OwnerRegistry } from '../../dist/policy/index.js';
import {
  DaemonCore,
  EventLog,
  DEFAULT_PROACTIVE_RECALL_COOLDOWN_MS,
  assessPublicChatSafety,
  formatPublicSafeRecallText,
} from '../../dist/daemon/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const ALEX_UUID = '11111111-2222-3333-4444-555555555555';
const STEVE_UUID = '22222222-3333-4444-5555-666666666666';

function withTempDir(t, prefix = 'gemini-ovo-sm-recall-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeCore({ dir, owners, worldRef, clock, ambientChat = true, profile = 'local' }) {
  const baseBody = new FakeBodyAdapter({ position: { x: 0, y: 64, z: 0 }, inventory: { bread: 1 } });
  const body = Object.assign(baseBody, {
    getWorldFingerprint: () => worldRef.current?.hashedSeed ?? null,
    getWorldIdentity: () => worldRef.current ?? null,
  });
  const profiles = new Map([[profile, { name: profile, host: '127.0.0.1', port: 'auto-lan', ambientChat }]]);
  const eventLog = new EventLog({ clock });
  const core = new DaemonCore({
    body,
    memoryDir: dir,
    profiles,
    owners,
    eventLog,
    clock,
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

test('public chat sensitivity filter blocks coordinates, chests/valuables, secrets, other owners, and uncertain memories while preserving provenance', () => {
  // Safe shared experience & safe owner_told anecdote
  const safeShared = assessPublicChatSafety({
    text: '上次咱俩在樱花林绕了一大圈又回到原点了',
    source: 'shared_experience',
    entryOwnerKey: 'uuid:alex',
    activeOwnerKey: 'uuid:alex',
    otherBoundOwnerNames: ['Steve'],
  });
  assert.equal(safeShared.safe, true);
  assert.equal(safeShared.category, 'safe');

  const safeOwnerTold = assessPublicChatSafety({
    text: '北坡营地是我们第一次见面的地方',
    source: 'owner_told',
    entryOwnerKey: 'uuid:alex',
    activeOwnerKey: 'uuid:alex',
    otherBoundOwnerNames: ['Steve'],
  });
  assert.equal(safeOwnerTold.safe, true);

  // Provenance rendering: owner_told ALWAYS framed with "你说过", never upgraded to "我们亲历"
  const renderedTold = formatPublicSafeRecallText({
    source: 'owner_told',
    text: '我们亲历过在北坡营地见面',
  });
  assert.ok(renderedTold.startsWith('你说过'));
  assert.equal(renderedTold.includes('我们亲历'), false);
  assert.equal(renderedTold.includes('我们一起经历过'), false);

  const renderedShared = formatPublicSafeRecallText({
    source: 'shared_experience',
    text: '上次咱俩在樱花林绕了一大圈又回到原点了',
  });
  assert.ok(renderedShared.startsWith('我们一起经历过'));

  // Coordinates / base locations
  for (const text of [
    '主基地在 x=120, y=64, z=-30 附近',
    '上次在 (100, 64, -20) 找到矿洞',
    '营地大概在 120 64 -30 那边',
    '挖矿高度在 Y=-54 很顺利',
    '我家在雪山后面那片湖边',
  ]) {
    const res = assessPublicChatSafety({ text, source: 'shared_experience' });
    assert.equal(res.safe, false, `expected coords/base blocked: ${text}`);
    assert.equal(res.category, 'coordinates');
  }

  // Storage / chest / stash locations & resource counts / valuables
  for (const text of [
    '箱子里有3组钻石',
    '私人箱子就在地窖角落',
    '仓库里还留着64个铁锭',
    '我把20颗绿宝石藏在木桶里了',
    'The vault chest has 3 stacks of diamonds',
  ]) {
    const res = assessPublicChatSafety({ text, source: 'shared_experience' });
    assert.equal(res.safe, false, `expected storage/resources blocked: ${text}`);
    assert.equal(res.category, 'storage_or_resources');
  }

  // Private conversations / secrets (text + metadata)
  for (const input of [
    { text: '私聊里跟你说的那件事别提', source: 'owner_told' },
    { text: '这是秘密，别告诉别人', source: 'owner_told' },
    { text: '北坡营地的故事', source: 'owner_told', meta: { private: true } },
    { text: '北坡营地的故事', source: 'shared_experience', meta: { sensitive: true } },
    { text: '北坡营地的故事', source: 'shared_experience', tags: ['私密'] },
  ]) {
    const res = assessPublicChatSafety(input);
    assert.equal(res.safe, false, `expected private/secret blocked: ${JSON.stringify(input)}`);
    assert.equal(res.category, 'private_or_secret');
  }

  // Other owner's / other people's experiences
  assert.equal(
    assessPublicChatSafety({
      text: '上次一起去海边看日落',
      source: 'shared_experience',
      entryOwnerKey: 'uuid:steve',
      activeOwnerKey: 'uuid:alex',
    }).category,
    'other_person',
  );
  assert.equal(
    assessPublicChatSafety({
      text: '上次和Steve一起在河边玩',
      source: 'shared_experience',
      entryOwnerKey: 'uuid:alex',
      activeOwnerKey: 'uuid:alex',
      otherBoundOwnerNames: ['Steve'],
    }).category,
    'other_person',
  );
  assert.equal(
    assessPublicChatSafety({
      text: '旁观看到别人搭了个大风车',
      source: 'owner_told',
    }).category,
    'other_person',
  );

  // Uncertain / fail-closed
  for (const input of [
    { text: '北坡营地的故事', source: 'shared_experience', meta: { visibility: 'uncertain' } },
    { text: '北坡营地的故事', source: 'shared_experience', meta: { public_safe: 'maybe' } },
    { text: '这件事不确定能不能公开说', source: 'owner_told' },
    { text: '918273', source: 'owner_told' },
    { text: '上次去河边', source: 'unknown_source' },
  ]) {
    const res = assessPublicChatSafety(input);
    assert.equal(res.safe, false, `expected fail-closed: ${JSON.stringify(input)}`);
    assert.equal(res.category, 'uncertain');
  }
});

test('proactive recall enforces location/topic triggers, 30-min cooldown boundary (29m59s vs 30m00s), same-session non-repeat, and silent suppression', async (t) => {
  const dir = withTempDir(t, 'gemini-ovo-sm-proactive-');
  const owners = new OwnerRegistry({ authMode: 'offline', owners: [{ name: 'Alex', uuid: ALEX_UUID }] });
  const worldRef = { current: { hashedSeed: '1111222233334444', lanMotd: 'Alex - Survival', spawnPos: { x: 0, y: 64, z: 0 } } };
  let now = 1_000_000;
  const { core, body } = makeCore({ dir, owners, worldRef, clock: () => now, ambientChat: true });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  assert.equal(DEFAULT_PROACTIVE_RECALL_COOLDOWN_MS, 30 * 60 * 1000);
  placePlayer(body, { name: 'Alex', uuid: ALEX_UUID, pos: { x: 100, y: 64, z: -20 } });

  // Seed 2 public-safe memories: one verified shared_experience at cherry grove, one owner_told about campfire
  const campfire = await core.call('memory', {
    action: 'remember',
    scope: 'shared',
    id: 'mem-campfire',
    text: '北坡营火是我们第一次聊通宵的地方',
    tags: ['营火', '北坡'],
    pos: { x: -80, y: 70, z: 50 },
    dimension: 'overworld',
  });
  await core.sharedMemoryStore.recordCurated({
    worldScopeKey: campfire.world_scope_key,
    ownerKey: campfire.owner_key,
    ownerName: 'Alex',
    id: 'mem-cherry',
    text: '上次咱俩在樱花林绕了一大圈又回到原点了',
    tags: ['樱花林', '迷路'],
    pos: { x: 100, y: 64, z: -20 },
    dimension: 'overworld',
    evidence: {
      kind: 'co_op_confirmed',
      verified: true,
      server_confirmed: true,
      ownerKey: `uuid:${ALEX_UUID.replace(/-/g, '')}`,
      proof_id: 'proof-cherry-1',
    },
  });
  // Also store a sensitive memory right at the same cherry grove -> must NEVER be chosen for proactive recall
  await core.call('memory', {
    action: 'remember',
    scope: 'shared',
    id: 'mem-sensitive-coords',
    text: '主基地坐标在 x=100, y=64, z=-20，箱子里有3组钻石',
    tags: ['樱花林', '箱子'],
    pos: { x: 100, y: 64, z: -20 },
    dimension: 'overworld',
  });

  // Wrong dimension at same coords must NOT match
  body.worldDimension = 'the_nether';
  body.pos = { x: 100, y: 64, z: -20 };
  core.onNoise({ epoch: core.epoch, type: 'location', pos: { x: 100, y: 64, z: -20 } });
  let page = await core.call('get_events', { after: 0, wait_s: 0 });
  assert.equal(page.events.filter((e) => e.type === 'world_moment' && e.kind === 'memory_recall').length, 0);

  // Revisit cherry grove in overworld -> emits 1 safe proactive recall for mem-cherry
  body.worldDimension = 'overworld';
  body.pos = { x: 103, y: 64, z: -18 };
  core.onNoise({ epoch: core.epoch, type: 'location', pos: { x: 103, y: 64, z: -18 } });
  page = await core.call('get_events', { after: page.next_cursor, wait_s: 0 });
  const firstMoments = page.events.filter((e) => e.type === 'world_moment' && e.kind === 'memory_recall');
  assert.equal(firstMoments.length, 1);
  assert.equal(firstMoments[0].memory_id, 'mem-cherry');
  assert.equal(firstMoments[0].source, 'shared_experience');
  assert.ok(firstMoments[0].text.startsWith('我们一起经历过'));
  assert.equal(firstMoments[0].text.includes('钻石'), false);

  // 29m59s later -> cooldown still active -> topic match for mem-campfire MUST be blocked
  now += 29 * 60 * 1000 + 59 * 1000;
  core.onChat({ epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '今晚去北坡营火那边看看风景吧' });
  page = await core.call('get_events', { after: page.next_cursor, wait_s: 0 });
  assert.equal(page.events.filter((e) => e.type === 'world_moment' && e.kind === 'memory_recall').length, 0);

  // +1s (exactly 30m00s since first proactive recall) -> topic match succeeds with owner_told phrasing
  now += 1000;
  core.onChat({ epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '说到北坡营火真怀念啊' });
  page = await core.call('get_events', { after: page.next_cursor, wait_s: 0 });
  const secondMoments = page.events.filter((e) => e.type === 'world_moment' && e.kind === 'memory_recall');
  assert.equal(secondMoments.length, 1);
  assert.equal(secondMoments[0].memory_id, 'mem-campfire');
  assert.equal(secondMoments[0].source, 'owner_told');
  assert.ok(secondMoments[0].text.startsWith('你说过'));

  // Even 31 minutes later in the SAME online session, mem-cherry MUST NOT be proactively repeated
  now += 31 * 60 * 1000;
  const repeatRes = core.sharedMemoryRecall.evaluateProactiveRecall({
    trigger: 'location',
    pos: { x: 100, y: 64, z: -20 },
    dimension: 'overworld',
    speak: true,
  });
  assert.equal(repeatRes.emitted, false);
  assert.equal(repeatRes.spoken, false);
  assert.equal(body.chatLines.length, 0);

  // Silent mode suppresses proactive recall completely even for a brand-new eligible memory
  await core.call('memory', {
    action: 'remember',
    scope: 'shared',
    id: 'mem-sunset',
    text: '海边悬崖的晚霞特别好看',
    tags: ['晚霞', '海边'],
    pos: { x: 300, y: 80, z: 300 },
    dimension: 'overworld',
  });
  core.sharedMemoryRecall.setSilent(true);
  const silentRes = core.sharedMemoryRecall.evaluateProactiveRecall({
    trigger: 'location',
    pos: { x: 300, y: 80, z: 300 },
    dimension: 'overworld',
    speak: true,
  });
  assert.equal(silentRes.emitted, false);
  assert.equal(silentRes.spoken, false);
  assert.equal(silentRes.reason, 'silent_mode');
  assert.equal(body.chatLines.length, 0);
  core.sharedMemoryRecall.setSilent(false);

  // Reconnect (new online session) clears same-session dedup so mem-cherry can be recalled again
  await core.call('disconnect', {});
  await core.call('connect', { profile: 'local' });
  placePlayer(body, { name: 'Alex', uuid: ALEX_UUID, pos: { x: 100, y: 64, z: -20 } });
  now += 31 * 60 * 1000;
  const afterReconn = core.sharedMemoryRecall.evaluateProactiveRecall({
    trigger: 'location',
    pos: { x: 100, y: 64, z: -20 },
    dimension: 'overworld',
    speak: true,
  });
  assert.equal(afterReconn.emitted, true);
  assert.equal(afterReconn.spoken, true);
  assert.equal(afterReconn.candidate?.memoryId, 'mem-cherry');
  assert.equal(body.chatLines.length, 1);
  assert.ok(body.chatLines[0].startsWith('我们一起经历过'));
});

test('manual owner inquiry bypasses 30-min proactive cooldown while enforcing public sensitivity filtering on chat recall and say', async (t) => {
  const dir = withTempDir(t, 'gemini-ovo-sm-manual-');
  const twoOwners = new OwnerRegistry({
    authMode: 'offline',
    owners: [
      { name: 'Alex', uuid: ALEX_UUID },
      { name: 'Steve', uuid: STEVE_UUID },
    ],
  });
  const worldRef = { current: { hashedSeed: '2222333344445555', lanMotd: 'Co-op World', spawnPos: { x: 0, y: 64, z: 0 } } };
  let now = 5_000_000;
  const { core, body } = makeCore({ dir, owners: twoOwners, worldRef, clock: () => now, ambientChat: true });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // Only Alex is present right now (unambiguous)
  placePlayer(body, { name: 'Alex', uuid: ALEX_UUID, pos: { x: 20, y: 64, z: 20 } });

  const alexStash = await core.call('memory', {
    action: 'remember',
    scope: 'shared',
    player: 'Alex',
    id: 'alex-stash',
    text: '私人箱子藏在地下室，箱子里有3组钻石',
    tags: ['箱子', '钻石'],
    pos: { x: 20, y: 64, z: 20 },
    dimension: 'overworld',
  });
  await core.sharedMemoryStore.recordCurated({
    worldScopeKey: alexStash.world_scope_key,
    ownerKey: alexStash.owner_key,
    ownerName: 'Alex',
    id: 'alex-bridge',
    text: '上次咱俩在木桥上被雨淋成了落汤鸡',
    tags: ['木桥', '下雨'],
    pos: { x: 20, y: 64, z: 20 },
    dimension: 'overworld',
    evidence: {
      kind: 'co_op_confirmed',
      verified: true,
      server_confirmed: true,
      ownerKey: `uuid:${ALEX_UUID.replace(/-/g, '')}`,
      proof_id: 'proof-bridge-1',
    },
  });
  await core.call('memory', {
    action: 'remember',
    scope: 'shared',
    player: 'Steve',
    id: 'steve-tower',
    text: '上次一起在灯塔顶端放烟花',
    tags: ['灯塔', '烟花'],
    pos: { x: 20, y: 64, z: 20 },
    dimension: 'overworld',
  });

  // Trigger proactive recall for alex-bridge -> starts 30-min proactive cooldown & marks alex-bridge recalled
  const pro = core.sharedMemoryRecall.evaluateProactiveRecall({
    trigger: 'location',
    pos: { x: 20, y: 64, z: 20 },
    dimension: 'overworld',
    speak: false,
  });
  assert.equal(pro.emitted, true);
  assert.equal(pro.candidate?.memoryId, 'alex-bridge');

  // Only 5 seconds later (inside 30-min cooldown!), Alex manually asks about 木桥 -> MUST succeed
  now += 5000;
  let page = await core.call('get_events', { after: 0, wait_s: 0 });
  core.onChat({ epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '你还记得木桥那次吗？' });
  page = await core.call('get_events', { after: page.next_cursor, wait_s: 0 });
  const manualSafeQ = page.events.find((e) => e.type === 'query' && e.text.includes('木桥'));
  assert.equal(manualSafeQ?.memory_recall?.status, 'ok');
  assert.equal(manualSafeQ?.memory_recall?.bypassed_proactive_cooldown, true);
  assert.equal(manualSafeQ?.memory_recall?.snippets?.length, 1);
  assert.equal(manualSafeQ?.memory_recall?.snippets?.[0]?.id, 'alex-bridge');
  assert.ok(manualSafeQ?.memory_recall?.snippets?.[0]?.rendered.startsWith('我们一起经历过'));

  // Replying with the public-safe snippet via real `say` succeeds
  const sayOk = await core.call('say', {
    text: manualSafeQ.memory_recall.snippets[0].rendered,
    reply_to: manualSafeQ.seq,
    request_id: 'say-safe-bridge',
  });
  assert.equal(sayOk.sent, true);
  assert.equal(body.chatLines.length, 1);
  assert.ok(body.chatLines[0].includes('木桥'));

  // Alex manually asks about 箱子 -> sensitive memory MUST be filtered out of public chat recall
  now += 2000;
  core.onChat({ epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '你还记得私人箱子里的钻石吗？' });
  page = await core.call('get_events', { after: page.next_cursor, wait_s: 0 });
  const manualSensQ = page.events.find((e) => e.type === 'query' && e.text.includes('箱子'));
  assert.equal(manualSensQ?.memory_recall?.status, 'ok');
  assert.equal(manualSensQ?.memory_recall?.snippets?.length, 0);
  assert.ok((manualSensQ?.memory_recall?.filtered_count ?? 0) >= 1);

  // Attempting to speak sensitive details via real `say` MUST be blocked with POLICY_DENIED (0 lines leaked)
  for (const [id, text] of [
    ['say-coords', '基地坐标在 x=120, y=64, z=-30'],
    ['say-stash', '箱子里有3组钻石'],
    ['say-secret', '私聊里说的秘密别告诉别人'],
    ['say-other', '上次和Steve一起在灯塔顶端放烟花'],
  ]) {
    await assert.rejects(
      core.call('say', { text, reply_to: manualSafeQ.seq, request_id: id }),
      { code: 'POLICY_DENIED' },
    );
  }
  assert.equal(body.chatLines.length, 1);

  // Alex asking about Steve's memory must NOT see Steve's memory
  core.onChat({ epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '你还记得灯塔烟花吗？' });
  page = await core.call('get_events', { after: page.next_cursor, wait_s: 0 });
  const crossOwnerQ = page.events.find((e) => e.type === 'query' && e.text.includes('灯塔'));
  assert.equal(crossOwnerQ?.memory_recall?.snippets?.length, 0);
});
