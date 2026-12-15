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
const MALLORY_UUID = '33333333-4444-5555-6666-777777777777';
const ALEX_POS = { x: 11, y: 64, z: -8 };

function withTempDir(t, prefix = 'gemini-ovo-sm-curate-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeScopedCore({
  dir,
  owners,
  worldId,
  profile = 'local',
  ambientChat = false,
  ambientCooldownMs = 60_000,
  eventLog,
}) {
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
    eventLog,
    tracePath: null,
    metricsPath: null,
    ambientChat,
    ambientCooldownMs,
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

test('verified owner gift is auto-curated independently of silent/ambientChat/cooldown/TTL without public chat and survives restart', async (t) => {
  const dir = withTempDir(t, 'gemini-ovo-sm-curate-e2e-');
  const owners = new OwnerRegistry({ authMode: 'offline', owners: [{ name: 'Alex', uuid: ALEX_UUID }] });
  const worldA = { hashedSeed: '1111222233334444', lanMotd: 'Alex - Survival', spawnPos: { x: 0, y: 64, z: 0 } };

  const { core, body } = makeScopedCore({ dir, owners, worldId: worldA, ambientChat: false, ambientCooldownMs: 300_000 });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // Active silent job + active chat cooldown + ambientChat=false must NOT block archival
  core.active = { id: 'job-silent', stepSilent: true, inputSummary: { params: { silent: true } }, yieldRequested: true };
  core.ownerChat.recordSpeech({ lane: 'owner' });

  placePlayer(body, { name: 'Alex', uuid: ALEX_UUID, pos: ALEX_POS });
  deliverVerifiedOwnerGift(core, body, {
    ownerName: 'Alex',
    ownerUuid: ALEX_UUID,
    offerText: '我给你丢了3个钻石',
    item: 'diamond',
    count: 3,
    dropPos: { x: 11.5, y: 64, z: -8 },
    dropUuid: 'gift-diamond-uuid-1',
  });

  // Recording must NEVER trigger public chat
  assert.equal(body.chatLines.length, 0);

  const recalledLive = await core.call('memory', { action: 'recall', scope: 'shared', query: '钻石' });
  assert.equal(recalledLive.ok, true);
  assert.equal(recalledLive.owner_key, `uuid:${ALEX_UUID.replace(/-/g, '')}`);
  assert.equal(recalledLive.curated_count, 1);
  assert.equal(recalledLive.results.length, 1);
  assert.equal(recalledLive.results[0].lane, 'curated');
  assert.equal(recalledLive.results[0].source, 'shared_experience');
  assert.equal(recalledLive.results[0].attribution, 'shared_experience');
  assert.equal(recalledLive.results[0].recall_prefix, '我们一起经历过');
  assert.ok(recalledLive.results[0].text.includes('钻石'));
  assert.equal(recalledLive.results[0].dimension, 'overworld');
  assert.deepEqual(recalledLive.results[0].pos, { x: 11, y: 64, z: -8 });
  await core.close();

  // Restart with ambientChat=true & injectable EventLog clock to prove ephemeral world_moment TTL expiry never loses curated facts
  let now = 50_000;
  const { core: core2, body: body2 } = makeScopedCore({
    dir,
    owners,
    worldId: worldA,
    ambientChat: true,
    ambientCooldownMs: 0,
    eventLog: new EventLog({ clock: () => now }),
  });
  t.after(() => core2.close());
  await core2.call('connect', { profile: 'local' });

  placePlayer(body2, { name: 'Alex', uuid: ALEX_UUID, pos: ALEX_POS });
  deliverVerifiedOwnerGift(core2, body2, {
    ownerName: 'Alex',
    ownerUuid: ALEX_UUID,
    offerText: '我给你丢了2个面包',
    item: 'bread',
    count: 2,
    dropPos: { x: 11.2, y: 64, z: -8 },
    dropUuid: 'gift-bread-uuid-2',
  });
  assert.equal(body2.chatLines.length, 0);

  // Advance clock beyond ephemeral world_moment TTL (90s)
  now += 120_000;
  const evPage = await core2.call('get_events', { after: 0, wait_s: 0 });
  assert.equal(evPage.events.some((e) => e.type === 'world_moment'), false);

  const recalledAfterRestart = await core2.call('memory', { action: 'recall', scope: 'shared', query: '礼物', limit: 5 });
  assert.equal(recalledAfterRestart.ok, true);
  assert.equal(recalledAfterRestart.curated_count, 2);
  assert.equal(recalledAfterRestart.results.length, 2);
  assert.equal(recalledAfterRestart.results[0].source, 'shared_experience');
  assert.ok(recalledAfterRestart.results[0].rendered.startsWith('我们一起经历过'));
});

test('negative guards reject non-evidence, chat claims, ambiguous participants, unknown/ambiguous worlds, and duplicate redeliveries', async (t) => {
  const dir = withTempDir(t, 'gemini-ovo-sm-curate-neg-');
  const twoOwners = new OwnerRegistry({
    authMode: 'offline',
    owners: [{ name: 'Alex', uuid: ALEX_UUID }, { name: 'Steve', uuid: STEVE_UUID }],
    friends: ['Bob'],
  });
  const worldA = { hashedSeed: '2222333344445555', lanMotd: 'Co-op A', spawnPos: { x: 0, y: 64, z: 0 } };
  const { core, body } = makeScopedCore({ dir, owners: twoOwners, worldId: worldA, ambientChat: false });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  placePlayer(body, { name: 'Alex', uuid: ALEX_UUID, pos: ALEX_POS });
  placePlayer(body, { name: 'Steve', uuid: STEVE_UUID, pos: ALEX_POS });
  placePlayer(body, { name: 'Mallory', uuid: MALLORY_UUID, pos: ALEX_POS });

  // 1. Nearby players alone + bare dropped item seen (no collect/gain)
  body.emit('drop', {
    epoch: core.epoch,
    type: 'spawn',
    entityId: 501,
    drop: { id: 501, uuid: 'bare-seen', item: 'emerald', count: 2, pos: ALEX_POS, spawnSeq: 501 },
    inventorySeq: body.invSeq,
  });

  // 2. Bare dropped item picked up + inventory gain WITHOUT verified owner attribution
  deliverVerifiedOwnerGift(core, body, { ownerName: 'Alex', offerText: null, item: 'gold_ingot', count: 2, dropUuid: 'bare-pickup' });

  // 3. Owner claiming in chat without actual drop/collect/inventory gain
  body.emit('chat', { epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '我给你丢了5个钻石' });

  // 4. Offer + collect packet WITHOUT server-confirmed inventory net gain
  body.emit('chat', { epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '我给你丢了2个铁锭' });
  body.emit('drop', {
    epoch: core.epoch,
    type: 'spawn',
    entityId: 502,
    drop: { id: 502, uuid: 'no-inv-gain', item: 'iron_ingot', count: 2, pos: ALEX_POS, spawnSeq: 502 },
    inventorySeq: body.invSeq,
  });
  body.invSeq += 1;
  body.emit('drop', { epoch: core.epoch, type: 'collect', entityId: 502, collectorEntityId: -1, self: true, item: 'iron_ingot', count: 2, inventorySeq: body.invSeq });
  body.emit('serverInventory', { epoch: core.epoch, seq: body.invSeq, dimension: body.dimension() });

  // 5. Stranger offering + dropping item
  deliverVerifiedOwnerGift(core, body, { ownerName: 'Mallory', ownerUuid: MALLORY_UUID, offerText: '我给你丢了1个苹果', item: 'apple', count: 1, dropUuid: 'stranger-apple' });

  // 6. Ambiguous participants: two bound owners both offer same item at same drop
  body.emit('chat', { epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '我给你丢了1个煤' });
  body.emit('chat', { epoch: core.epoch, name: 'Steve', uuid: STEVE_UUID, text: '我给你丢了1个煤' });
  deliverVerifiedOwnerGift(core, body, { ownerName: 'Alex', offerText: null, item: 'coal', count: 1, dropUuid: 'ambig-two-owners' });

  // 7. Bot's own discarded/recollected drop
  body.emit('chat', { epoch: core.epoch, name: 'Alex', uuid: ALEX_UUID, text: '我给你丢了1个火把' });
  core.stateSync.rememberDiscardedDrops([509], 'torch', 1);
  deliverVerifiedOwnerGift(core, body, { ownerName: 'Alex', offerText: null, item: 'torch', count: 1, entityId: 509, dropUuid: 'discarded-torch' });

  assert.equal((await core.call('memory', { action: 'recall', scope: 'shared', player: 'Alex', query: '' })).curated_count, 0);
  assert.equal((await core.call('memory', { action: 'recall', scope: 'shared', player: 'Steve', query: '' })).curated_count, 0);

  // 8. Duplicate / re-delivered identical event (same drop.uuid) must NOT duplicate
  deliverVerifiedOwnerGift(core, body, { ownerName: 'Alex', ownerUuid: ALEX_UUID, offerText: '我给你丢了3个钻石', item: 'diamond', count: 3, dropUuid: 'dup-diamond-uuid' });
  deliverVerifiedOwnerGift(core, body, { ownerName: 'Alex', ownerUuid: ALEX_UUID, offerText: '我给你丢了3个钻石', item: 'diamond', count: 3, dropUuid: 'dup-diamond-uuid' });
  const alexAfterDup = await core.call('memory', { action: 'recall', scope: 'shared', player: 'Alex', query: '钻石' });
  assert.equal(alexAfterDup.curated_count, 1);
  assert.equal(alexAfterDup.results.length, 1);
  await core.close();

  // 9. Duplicate owner name without UUID in OwnerRegistry -> ambiguous participant -> 0 records
  const dupNameOwners = new OwnerRegistry({
    authMode: 'offline',
    owners: [{ name: 'Alex', uuid: ALEX_UUID }, { name: 'Alex', uuid: STEVE_UUID }],
  });
  const { core: dupCore, body: dupBody } = makeScopedCore({
    dir,
    owners: dupNameOwners,
    worldId: { hashedSeed: '6666777788889999', lanMotd: 'DupOwner', spawnPos: { x: 0, y: 64, z: 0 } },
  });
  t.after(() => dupCore.close());
  await dupCore.call('connect', { profile: 'local' });
  placePlayer(dupBody, { name: 'Alex', uuid: null, pos: ALEX_POS });
  deliverVerifiedOwnerGift(dupCore, dupBody, { ownerName: 'Alex', ownerUuid: null, offerText: '我给你丢了2个面包', item: 'bread', count: 2, dropUuid: 'dup-owner-bread' });
  const dupRecall = await dupCore.call('memory', { action: 'recall', scope: 'shared', player: 'Alex', meta: { owner_uuid: ALEX_UUID } });
  assert.equal(dupRecall.curated_count, 0);
  await dupCore.close();

  // 10. Unknown world identity (no seed) & ambiguous same-seed copy pause auto-archival without contaminating worldA
  const singleOwner = new OwnerRegistry({ owners: [{ name: 'Alex', uuid: ALEX_UUID }] });
  for (const badWorld of [{ hashedSeed: null }, { hashedSeed: '2222333344445555', lanMotd: null, spawnPos: null }]) {
    const { core: badCore, body: badBody } = makeScopedCore({ dir, owners: singleOwner, worldId: badWorld });
    t.after(() => badCore.close());
    await badCore.call('connect', { profile: 'local' });
    placePlayer(badBody, { name: 'Alex', uuid: ALEX_UUID, pos: ALEX_POS });
    deliverVerifiedOwnerGift(badCore, badBody, { ownerName: 'Alex', ownerUuid: ALEX_UUID, offerText: '我给你丢了2个苹果', item: 'apple', count: 2 });
    await badCore.close();
  }

  const { core: verifyCore } = makeScopedCore({ dir, owners: twoOwners, worldId: worldA });
  t.after(() => verifyCore.close());
  await verifyCore.call('connect', { profile: 'local' });
  const verifyWorldA = await verifyCore.call('memory', { action: 'recall', scope: 'shared', player: 'Alex', query: '' });
  assert.equal(verifyWorldA.curated_count, 1);
  assert.equal(verifyWorldA.results[0].text.includes('钻石'), true);
  assert.equal(verifyWorldA.results.some((r) => r.text.includes('苹果')), false);
});

test('curated cap stays at 50 per (world, owner), evicting oldest curated entry without affecting manual lane or other owners/worlds', async (t) => {
  const dir = withTempDir(t, 'gemini-ovo-sm-curate-cap-');
  const twoOwners = new OwnerRegistry({
    authMode: 'offline',
    owners: [{ name: 'Alex', uuid: ALEX_UUID }, { name: 'Steve', uuid: STEVE_UUID }],
  });
  const world1 = { hashedSeed: 'aaaa1111bbbb2222', lanMotd: 'World 1', spawnPos: { x: 0, y: 64, z: 0 } };
  const world2 = { hashedSeed: 'cccc3333dddd4444', lanMotd: 'World 2', spawnPos: { x: 0, y: 64, z: 0 } };

  const { core, body } = makeScopedCore({ dir, owners: twoOwners, worldId: world1, ambientChat: false });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // Manual pinned entries for Alex in World 1
  await core.call('memory', { action: 'remember', scope: 'shared', player: 'Alex', id: 'pin-1', text: '北坡营地是我们第一次搭棚的地方', tags: ['营地'] });
  await core.call('memory', { action: 'remember', scope: 'shared', player: 'Alex', id: 'pin-2', text: '矿洞口种了两棵樱花树', tags: ['樱花'] });

  placePlayer(body, { name: 'Alex', uuid: ALEX_UUID, pos: ALEX_POS });
  placePlayer(body, { name: 'Steve', uuid: STEVE_UUID, pos: { x: 12, y: 64, z: -8 } });

  // Auto-curate 51 distinct verified gifts for Alex in World 1 (counts 1..51)
  for (let i = 1; i <= 51; i++) {
    deliverVerifiedOwnerGift(core, body, {
      ownerName: 'Alex',
      ownerUuid: ALEX_UUID,
      offerText: `我给你丢了${i}个面包`,
      item: 'bread',
      count: i,
      dropPos: ALEX_POS,
      dropUuid: `alex-w1-bread-${i}`,
    });
  }

  // Auto-curate 1 verified gift for Steve in World 1
  deliverVerifiedOwnerGift(core, body, {
    ownerName: 'Steve',
    ownerUuid: STEVE_UUID,
    offerText: '我给你丢了4个苹果',
    item: 'apple',
    count: 4,
    dropPos: { x: 12, y: 64, z: -8 },
    dropUuid: 'steve-w1-apple-1',
  });
  assert.equal(body.chatLines.length, 0);
  await core.close();

  // Auto-curate 1 verified gift for Alex in World 2
  const { core: coreW2, body: bodyW2 } = makeScopedCore({ dir, owners: twoOwners, worldId: world2, ambientChat: false });
  t.after(() => coreW2.close());
  await coreW2.call('connect', { profile: 'local' });
  placePlayer(bodyW2, { name: 'Alex', uuid: ALEX_UUID, pos: ALEX_POS });
  deliverVerifiedOwnerGift(coreW2, bodyW2, {
    ownerName: 'Alex',
    ownerUuid: ALEX_UUID,
    offerText: '我给你丢了2个钻石',
    item: 'diamond',
    count: 2,
    dropUuid: 'alex-w2-diamond-1',
  });
  await coreW2.close();

  // Reload World 1 after restart and verify exact counts, eviction of 1st gift, retention of 51st & manual entries, and Steve isolation
  const { core: reload1 } = makeScopedCore({ dir, owners: twoOwners, worldId: world1, ambientChat: false });
  t.after(() => reload1.close());
  await reload1.call('connect', { profile: 'local' });

  const alexW1 = await reload1.call('memory', { action: 'recall', scope: 'shared', player: 'Alex', query: '面包', meta: { lane: 'curated' }, limit: 20 });
  assert.equal(alexW1.curated_count, 50);
  assert.equal(alexW1.manual_count, 2);
  const alexNewest = await reload1.call('memory', { action: 'recall', scope: 'shared', player: 'Alex', query: '51个面包', meta: { lane: 'curated' } });
  assert.equal(alexNewest.results.some((r) => r.text.includes('51个面包')), true);
  const alexOldest = await reload1.call('memory', { action: 'recall', scope: 'shared', player: 'Alex', query: '1个面包', meta: { lane: 'curated' }, limit: 20 });
  assert.equal(alexOldest.results.some((r) => r.text === 'Alex送了我1个面包'), false);

  const alexManual = await reload1.call('memory', { action: 'recall', scope: 'shared', player: 'Alex', query: '营地', meta: { lane: 'manual' } });
  assert.equal(alexManual.results.length, 1);
  assert.equal(alexManual.results[0].id, 'pin-1');

  const steveW1 = await reload1.call('memory', { action: 'recall', scope: 'shared', player: 'Steve', query: '' });
  assert.equal(steveW1.curated_count, 1);
  assert.equal(steveW1.manual_count, 0);
  assert.equal(steveW1.results[0].text.includes('苹果'), true);
  await reload1.close();

  // Reload World 2 and confirm Alex's World 2 quota is independent
  const { core: reload2 } = makeScopedCore({ dir, owners: twoOwners, worldId: world2, ambientChat: false });
  t.after(() => reload2.close());
  await reload2.call('connect', { profile: 'local' });
  const alexW2 = await reload2.call('memory', { action: 'recall', scope: 'shared', player: 'Alex', query: '' });
  assert.equal(alexW2.curated_count, 1);
  assert.equal(alexW2.results[0].text.includes('钻石'), true);
});
