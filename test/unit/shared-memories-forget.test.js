import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { OwnerRegistry } from '../../dist/policy/index.js';
import { DaemonCore } from '../../dist/daemon/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const ALEX_UUID = '11111111-2222-3333-4444-555555555555';
const STEVE_UUID = '22222222-3333-4444-5555-666666666666';
const MALLORY_UUID = '33333333-4444-5555-6666-777777777777';
const ALEX_POS = { x: 11, y: 64, z: -8 };

function withTempDir(t, prefix = 'gemini-ovo-sm-forget-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeScopedCore({ dir, owners, worldId, profile = 'local', ambientChat = false }) {
  const baseBody = new FakeBodyAdapter({ position: { x: 10.5, y: 64, z: -8.5 }, inventory: { bread: 1 } });
  const body = Object.assign(baseBody, {
    getWorldFingerprint: () => worldId?.hashedSeed ?? null,
    getWorldIdentity: () => worldId ?? null,
  });
  const profiles = new Map([[profile, { name: profile, host: '127.0.0.1', port: 'auto-lan', ambientChat }]]);
  const core = new DaemonCore({
    body,
    memoryDir: dir,
    profiles,
    owners,
    tracePath: null,
    metricsPath: null,
    ambientChat,
  });
  return { core, body };
}

function placePlayer(body, { name, uuid = null, pos = ALEX_POS }) {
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

function deliverVerifiedOwnerGift(core, body, {
  ownerName,
  ownerUuid = null,
  offerText,
  item,
  count = 1,
  dropPos = ALEX_POS,
  dropUuid = null,
  spawnSeq = null,
  entityId = null,
}) {
  const id = entityId ?? body._nextEntityId++;
  if (offerText) body.emit('chat', { epoch: core.epoch, name: ownerName, uuid: ownerUuid, text: offerText });
  const drop = { id, uuid: dropUuid ?? `drop-uuid-${id}`, item, count, pos: { ...dropPos }, spawnSeq: spawnSeq ?? id };
  body.emit('drop', { epoch: core.epoch, type: 'spawn', entityId: id, drop, inventorySeq: body.invSeq });
  body.inventory[item] = (body.inventory[item] ?? 0) + count;
  body.invSeq += 1;
  body.emit('drop', {
    epoch: core.epoch,
    type: 'collect',
    entityId: id,
    collectorEntityId: -1,
    self: true,
    item,
    count,
    drop,
    inventorySeq: body.invSeq,
  });
  body.emit('serverInventory', { epoch: core.epoch, seq: body.invSeq, dimension: body.dimension() });
  return { id, drop, inventorySeq: body.invSeq };
}

test('forgets curated and manual entries via both MCP memory tool and owner chat, clarifying before deleting on multi-match', async (t) => {
  const dir = withTempDir(t, 'gemini-ovo-sm-forget-basic-');
  const owners = new OwnerRegistry({ authMode: 'offline', owners: [{ name: 'Alex', uuid: ALEX_UUID }] });
  const worldA = { hashedSeed: '1111222233334444', lanMotd: 'Alex - Survival', spawnPos: { x: 0, y: 64, z: 0 } };
  const { core, body } = makeScopedCore({ dir, owners, worldId: worldA });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  placePlayer(body, { name: 'Alex', uuid: ALEX_UUID, pos: ALEX_POS });

  // 2 auto-curated shared experiences (both mention 钻石 -> ambiguous if queried with just '钻石')
  deliverVerifiedOwnerGift(core, body, {
    ownerName: 'Alex',
    ownerUuid: ALEX_UUID,
    offerText: '我给你丢了3个钻石',
    item: 'diamond',
    count: 3,
    dropUuid: 'curated-dia-3',
  });
  deliverVerifiedOwnerGift(core, body, {
    ownerName: 'Alex',
    ownerUuid: ALEX_UUID,
    offerText: '我给你丢了5个钻石',
    item: 'diamond',
    count: 5,
    dropUuid: 'curated-dia-5',
  });

  // 2 manual records (one via MCP, one via chat; both mention 营地)
  await core.call('memory', {
    action: 'remember',
    scope: 'shared',
    id: 'pin-north-camp',
    text: '北坡营地是我们第一次搭棚的地方',
    tags: ['营地', '北坡'],
  });
  core.onChat({ epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '记住南坡营地有天然温泉' });

  // Casual owner self-report ("我忘记带铁镐了") must NOT trigger memory forget
  core.onChat({ epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '我忘记带铁镐了' });
  const before = await core.call('memory', { action: 'recall', scope: 'shared', query: '' });
  assert.equal(before.curated_count, 2);
  assert.equal(before.manual_count, 2);

  // Ambiguous forget via MCP tool ('钻石' matches 2 curated entries) -> clarify, 0 deleted
  const ambigTool = await core.call('memory', { action: 'forget', scope: 'shared', query: '钻石' });
  assert.equal(ambigTool.ok, false);
  assert.equal(ambigTool.status, 'clarify');
  assert.equal(ambigTool.needs_clarification, true);
  assert.equal(ambigTool.deleted_count, 0);
  assert.equal(ambigTool.candidates.length, 2);

  // Ambiguous forget via owner chat ('忘掉营地') -> clarify, 0 deleted
  core.onChat({ epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '忘掉关于营地的记忆' });
  const evPage1 = await core.call('get_events', { after: 0, wait_s: 0 });
  const clarifyEv = [...evPage1.events].reverse().find((e) => e.type === 'query' && e.text.includes('营地'));
  assert.equal(clarifyEv?.memory_action?.status, 'clarify');
  assert.equal(clarifyEv?.memory_action?.needs_clarification, true);
  assert.equal(clarifyEv?.memory_action?.deleted_count, 0);
  assert.equal(clarifyEv?.memory_action?.candidates?.length, 2);

  // Both pairs still intact after clarification
  const stillIntact = await core.call('memory', { action: 'recall', scope: 'shared', query: '' });
  assert.equal(stillIntact.curated_count, 2);
  assert.equal(stillIntact.manual_count, 2);

  // Forget 1 curated entry via MCP tool using disambiguated id from candidates
  const dia3Candidate = ambigTool.candidates.find((c) => c.label.includes('3个钻石'));
  assert.ok(dia3Candidate);
  const forgetCuratedTool = await core.call('memory', { action: 'forget', scope: 'shared', id: dia3Candidate.id });
  assert.equal(forgetCuratedTool.ok, true);
  assert.equal(forgetCuratedTool.status, 'forgotten');
  assert.equal(forgetCuratedTool.deleted_count, 1);
  assert.equal(forgetCuratedTool.lane, 'curated');
  assert.equal(forgetCuratedTool.id, dia3Candidate.id);

  // Forget 1 manual entry via MCP tool by exact id
  const forgetManualTool = await core.call('memory', { action: 'forget', scope: 'shared', id: 'pin-north-camp' });
  assert.equal(forgetManualTool.ok, true);
  assert.equal(forgetManualTool.status, 'forgotten');
  assert.equal(forgetManualTool.lane, 'manual');

  // Forget remaining curated entry (5个钻石) via owner chat
  const cursor1 = evPage1.next_cursor;
  core.onChat({ epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '请忘掉5个钻石那件事' });
  // Forget remaining manual entry (南坡营地) via owner chat
  core.onChat({ epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '忘掉南坡营地有天然温泉' });
  const evPage2 = await core.call('get_events', { after: cursor1, wait_s: 0 });
  const chatForgots = evPage2.events.filter((e) => e.type === 'query' && e.memory_action?.status === 'forgotten');
  assert.equal(chatForgots.length, 2);
  assert.deepEqual(chatForgots.map((e) => e.memory_action.lane).sort(), ['curated', 'manual']);

  const afterAll = await core.call('memory', { action: 'recall', scope: 'shared', query: '' });
  assert.equal(afterAll.curated_count, 0);
  assert.equal(afterAll.manual_count, 0);
  assert.equal(afterAll.results.length, 0);
});

test('enforces owner/world isolation, refuses unknown/ambiguous/untrusted scopes, and keeps repeated forgets idempotent', async (t) => {
  const dir = withTempDir(t, 'gemini-ovo-sm-forget-iso-');
  const twoOwners = new OwnerRegistry({
    authMode: 'offline',
    owners: [
      { name: 'Alex', uuid: ALEX_UUID },
      { name: 'Steve', uuid: STEVE_UUID },
    ],
  });
  const worldA = { hashedSeed: 'aaaa1111bbbb2222', lanMotd: 'Co-op Save A', spawnPos: { x: 0, y: 64, z: 0 } };
  const worldB = { hashedSeed: 'aaaa1111bbbb2222', lanMotd: 'Co-op Save B', spawnPos: { x: 0, y: 64, z: 0 } };

  const { core: coreA, body: bodyA } = makeScopedCore({ dir, owners: twoOwners, worldId: worldA });
  t.after(() => coreA.close());
  await coreA.call('connect', { profile: 'local' });

  // Legacy notes remain untouched by shared forget
  await coreA.call('memory', { action: 'remember', scope: 'world', id: 'shared-id-1', text: '世界公共路标' });
  await coreA.call('memory', { action: 'remember', scope: 'character', id: 'shared-id-1', text: '角色挖矿经验' });

  // Same ID & similar text for Alex and Steve in World A, plus an unrelated record for Alex
  await coreA.call('memory', { action: 'remember', scope: 'shared', player: 'Alex', id: 'shared-id-1', text: '黑曜石祭坛秘密' });
  await coreA.call('memory', { action: 'remember', scope: 'shared', player: 'Alex', id: 'alex-keep', text: '河边钓鱼台很安静' });
  await coreA.call('memory', { action: 'remember', scope: 'shared', player: 'Steve', id: 'shared-id-1', text: '黑曜石祭坛秘密' });

  placePlayer(bodyA, { name: 'Alex', uuid: ALEX_UUID, pos: ALEX_POS });
  placePlayer(bodyA, { name: 'Steve', uuid: STEVE_UUID, pos: { x: 14, y: 64, z: -8 } });
  deliverVerifiedOwnerGift(coreA, bodyA, {
    ownerName: 'Alex', ownerUuid: ALEX_UUID, offerText: '我给你丢了2个绿宝石', item: 'emerald', count: 2, dropUuid: 'alex-em-wA',
  });
  deliverVerifiedOwnerGift(coreA, bodyA, {
    ownerName: 'Steve', ownerUuid: STEVE_UUID, offerText: '我给你丢了2个绿宝石', item: 'emerald', count: 2, dropPos: { x: 14, y: 64, z: -8 }, dropUuid: 'steve-em-wA',
  });

  // Same ID & text for Alex in World B (same-seed copy with different MOTD)
  const { core: coreB } = makeScopedCore({ dir, owners: twoOwners, worldId: worldB });
  t.after(() => coreB.close());
  await coreB.call('connect', { profile: 'local' });
  await coreB.call('memory', { action: 'remember', scope: 'shared', player: 'Alex', id: 'shared-id-1', text: '黑曜石祭坛秘密' });
  await coreB.close();

  // Refusals: ambiguous owner, untrusted player, stranger chat, empty target
  assert.equal((await coreA.call('memory', { action: 'forget', scope: 'shared', id: 'shared-id-1' })).reason, 'ambiguous_owner');
  assert.equal((await coreA.call('memory', { action: 'forget', scope: 'shared', player: 'Mallory', id: 'shared-id-1' })).reason, 'untrusted_owner');
  assert.equal((await coreA.call('memory', { action: 'forget', scope: 'shared', player: 'Alex' })).reason, 'missing_forget_target');
  coreA.onChat({ epoch: coreA.epoch, name: 'Mallory', uuid: MALLORY_UUID, text: '忘掉黑曜石祭坛秘密' });

  // Forget Alex's manual + curated entries in World A
  const f1 = await coreA.call('memory', { action: 'forget', scope: 'shared', player: 'Alex', id: 'shared-id-1' });
  assert.equal(f1.ok, true);
  assert.equal(f1.status, 'forgotten');
  const f2 = await coreA.call('memory', { action: 'forget', scope: 'shared', player: 'Alex', query: '绿宝石' });
  assert.equal(f2.ok, true);
  assert.equal(f2.status, 'forgotten');

  // Repeating identical forget requests is idempotent and must NOT widen impact to alex-keep
  const repId = await coreA.call('memory', { action: 'forget', scope: 'shared', player: 'Alex', id: 'shared-id-1' });
  assert.equal(repId.ok, true);
  assert.equal(repId.status, 'already_forgotten');
  assert.equal(repId.already_forgotten, true);
  assert.equal(repId.deleted_count, 0);
  const repQuery = await coreA.call('memory', { action: 'forget', scope: 'shared', player: 'Alex', query: '绿宝石' });
  assert.equal(repQuery.ok, true);
  assert.equal(repQuery.status, 'not_found');
  assert.equal(repQuery.deleted_count, 0);

  // Alex's unrelated memory, Steve's World A memories, and legacy world/character notes all remain intact
  const alexA = await coreA.call('memory', { action: 'recall', scope: 'shared', player: 'Alex', query: '' });
  assert.equal(alexA.manual_count, 1);
  assert.equal(alexA.curated_count, 0);
  assert.equal(alexA.results[0].id, 'alex-keep');

  const steveA = await coreA.call('memory', { action: 'recall', scope: 'shared', player: 'Steve', query: '' });
  assert.equal(steveA.manual_count, 1);
  assert.equal(steveA.curated_count, 1);

  assert.equal((await coreA.call('memory', { action: 'world_get' })).notes.length, 1);
  assert.equal((await coreA.call('memory', { action: 'recall', scope: 'character', query: '挖矿' })).character.lessons.length, 1);
  await coreA.close();

  // World B (Alex) remains intact; unknown/ambiguous worlds refuse forget
  const { core: coreB2 } = makeScopedCore({ dir, owners: twoOwners, worldId: worldB });
  t.after(() => coreB2.close());
  await coreB2.call('connect', { profile: 'local' });
  const alexB = await coreB2.call('memory', { action: 'recall', scope: 'shared', player: 'Alex', query: '黑曜石' });
  assert.equal(alexB.results.length, 1);
  await coreB2.close();

  for (const badWorld of [{ hashedSeed: null }, { hashedSeed: 'aaaa1111bbbb2222', lanMotd: null, spawnPos: null }]) {
    const { core: badCore } = makeScopedCore({ dir, owners: twoOwners, worldId: badWorld });
    t.after(() => badCore.close());
    await badCore.call('connect', { profile: 'local' });
    const refused = await badCore.call('memory', { action: 'forget', scope: 'shared', player: 'Alex', id: 'alex-keep' });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 'refused');
    await badCore.close();
  }
});

test('purges recall cache and pending talk candidates, stores zero plaintext in tombstones, blocks restart/revisit/late redelivery, and allows fresh independent events', async (t) => {
  const dir = withTempDir(t, 'gemini-ovo-sm-forget-tomb-');
  const owners = new OwnerRegistry({ authMode: 'offline', owners: [{ name: 'Alex', uuid: ALEX_UUID }] });
  const worldA = { hashedSeed: '7777888899990000', lanMotd: 'Alex - Main', spawnPos: { x: 0, y: 64, z: 0 } };
  const secretManualText = '地下密室密码是星辰大海';
  const oldDropUuid = 'late-redelivery-diamond-token-99';

  const { core, body } = makeScopedCore({ dir, owners, worldId: worldA });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });
  placePlayer(body, { name: 'Alex', uuid: ALEX_UUID, pos: ALEX_POS });

  // Record 1 curated gift and 1 manual note at ALEX_POS
  deliverVerifiedOwnerGift(core, body, {
    ownerName: 'Alex', ownerUuid: ALEX_UUID, offerText: '我给你丢了4个钻石', item: 'diamond', count: 4, dropPos: ALEX_POS, dropUuid: oldDropUuid,
  });
  const savedManual = await core.call('memory', {
    action: 'remember', scope: 'shared', id: 'secret-vault', text: secretManualText, tags: ['密室'], pos: ALEX_POS, dimension: 'overworld',
  });
  assert.equal(savedManual.ok, true);

  // Prime in-memory recall cache
  const primed = await core.call('memory', { action: 'recall', scope: 'shared', pos: ALEX_POS, dimension: 'overworld', limit: 5 });
  assert.equal(primed.results.length, 2);
  const curatedRec = primed.results.find((r) => r.lane === 'curated');
  assert.ok(curatedRec);

  // Queue pending talk candidates (world_moment) in EventLog + subscribe an onForget listener (for #53 proactive recall)
  const worldScopeKey = primed.world_scope_key;
  const ownerKey = primed.owner_key;
  core.events.append('world_moment', {
    kind: 'memory_recall',
    memory_id: curatedRec.id,
    world_scope_key: worldScopeKey,
    owner_key: ownerKey,
    text: curatedRec.text,
  }, { ephemeral: true, ttlMs: 90_000 });
  core.events.append('world_moment', {
    kind: 'memory_recall',
    memory_id: 'secret-vault',
    world_scope_key: worldScopeKey,
    owner_key: ownerKey,
    text: secretManualText,
  }, { ephemeral: true, ttlMs: 90_000 });
  core.events.append('world_moment', {
    kind: 'memory_recall',
    memory_id: 'unrelated-memory-id',
    world_scope_key: worldScopeKey,
    owner_key: ownerKey,
    text: '不相关的待讲候选',
  }, { ephemeral: true, ttlMs: 90_000 });

  const hookEvents = [];
  core.sharedMemoryStore.onForget((evt) => hookEvents.push(evt));

  // Forget both entries (curated via MCP, manual via owner chat)
  const forgotCurated = await core.call('memory', { action: 'forget', scope: 'shared', id: curatedRec.id });
  assert.equal(forgotCurated.ok, true);
  assert.equal(forgotCurated.tombstoned_evidence_hashes, 1);

  core.onChat({ epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '忘掉地下密室密码是星辰大海' });

  // Pending talk candidates for forgotten IDs are purged synchronously, unrelated candidate remains, hook fired twice
  assert.equal(hookEvents.length, 2);
  assert.equal(core.sharedMemoryStore.isTombstoned(worldScopeKey, ownerKey, { id: curatedRec.id }), true);
  assert.equal(core.sharedMemoryStore.isTombstoned(worldScopeKey, ownerKey, { id: 'secret-vault' }), true);
  const evAfterForget = await core.call('get_events', { after: 0, wait_s: 0 });
  const moments = evAfterForget.events.filter((e) => e.type === 'world_moment');
  assert.equal(moments.some((m) => m.memory_id === curatedRec.id || m.memory_id === 'secret-vault'), false);
  assert.equal(moments.some((m) => m.memory_id === 'unrelated-memory-id'), true);

  // Recall cache invalidated synchronously
  const cachedAfterForget = await core.call('memory', { action: 'recall', scope: 'shared', pos: ALEX_POS, dimension: 'overworld', limit: 5 });
  assert.equal(cachedAfterForget.results.length, 0);

  await core.close();

  // Inspect persisted JSON files on disk: ZERO forgotten plaintext or raw drop token anywhere!
  const sharedDir = join(dir, 'shared-memories');
  const files = readdirSync(sharedDir).filter((f) => f.endsWith('.json') && f !== '_world-index.json');
  assert.equal(files.length, 1);
  const rawDisk = readFileSync(join(sharedDir, files[0]), 'utf8');
  assert.equal(rawDisk.includes(secretManualText), false, 'forgotten manual plaintext must never be saved on disk');
  assert.equal(rawDisk.includes('送了我4个钻石'), false, 'forgotten curated plaintext must never be saved on disk');
  assert.equal(rawDisk.includes(oldDropUuid), false, 'raw evidence/drop token must not be retained in tombstones');
  const parsedDisk = JSON.parse(rawDisk);
  assert.equal(parsedDisk.manual.length, 0);
  assert.equal(parsedDisk.curated.length, 0);
  assert.equal(parsedDisk.tombstones.ids.length, 2);
  assert.ok(parsedDisk.tombstones.ids.every((x) => /^id:[a-f0-9]{32}$/.test(x)));
  assert.equal(rawDisk.includes('secret-vault'), false, 'raw external manual ID must not persist in tombstones');
  assert.equal(parsedDisk.tombstones.evidenceHashes.length, 1);
  assert.match(parsedDisk.tombstones.evidenceHashes[0], /^[a-f0-9]{64}$/);

  // Restart: revisit old location, chat recall, replay old manual ID, and redeliver exact old gift event -> NONE resurrect!
  const { core: core2, body: body2 } = makeScopedCore({ dir, owners, worldId: worldA });
  t.after(() => core2.close());
  await core2.call('connect', { profile: 'local' });
  placePlayer(body2, { name: 'Alex', uuid: ALEX_UUID, pos: ALEX_POS });

  const revisitLoc = await core2.call('memory', { action: 'recall', scope: 'shared', pos: ALEX_POS, dimension: 'overworld' });
  assert.equal(revisitLoc.results.length, 0);
  core2.onChat({ epoch: core2.epoch, name: 'Alex', uuid: ALEX_UUID, text: '你还记得地下密室吗？' });
  const chatEvs = await core2.call('get_events', { after: 0, wait_s: 0 });
  const recallEv = chatEvs.events.find((e) => e.type === 'query' && e.memory_recall);
  assert.equal(recallEv?.memory_recall?.snippets?.length, 0);

  const replayManual = await core2.call('memory', { action: 'remember', scope: 'shared', id: 'secret-vault', text: secretManualText });
  assert.equal(replayManual.ok, false);
  assert.equal(replayManual.reason, 'tombstoned');

  // Exact same old event redelivered late (same dropUuid) -> blocked by evidenceHash tombstone!
  deliverVerifiedOwnerGift(core2, body2, {
    ownerName: 'Alex', ownerUuid: ALEX_UUID, offerText: '我给你丢了4个钻石', item: 'diamond', count: 4, dropPos: ALEX_POS, dropUuid: oldDropUuid,
  });
  const afterRedelivery = await core2.call('memory', { action: 'recall', scope: 'shared', query: '钻石' });
  assert.equal(afterRedelivery.curated_count, 0);
  assert.equal(afterRedelivery.results.length, 0);

  // Brand-new independent similar event (fresh dropUuid) -> MUST be recorded cleanly!
  deliverVerifiedOwnerGift(core2, body2, {
    ownerName: 'Alex', ownerUuid: ALEX_UUID, offerText: '我给你丢了4个钻石', item: 'diamond', count: 4, dropPos: ALEX_POS, dropUuid: 'fresh-independent-diamond-token-100',
  });
  const afterFresh = await core2.call('memory', { action: 'recall', scope: 'shared', query: '钻石' });
  assert.equal(afterFresh.curated_count, 1);
  assert.equal(afterFresh.results.length, 1);
  assert.notEqual(afterFresh.results[0].id, curatedRec.id);
  assert.equal(afterFresh.results[0].source, 'shared_experience');
});

