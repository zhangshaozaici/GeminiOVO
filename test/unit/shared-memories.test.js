import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { OwnerRegistry } from '../../dist/policy/index.js';
import { DaemonCore, SharedMemoryStore, resolveWorldIdentity } from '../../dist/daemon/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

function withTempDir(t, prefix = 'gemini-ovo-sm-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('OwnerRegistry resolves canonical owner keys, enforces auth mode, and refuses ambiguous or non-owner identities', () => {
  const offline = new OwnerRegistry({
    authMode: 'offline',
    owners: [
      { name: 'Alex', uuid: '11111111-2222-3333-4444-555555555555' },
      'Steve',
    ],
    friends: ['Bob'],
  });

  const byCaseName = offline.resolveOwnerIdentity({ name: 'alex' });
  assert.equal(byCaseName.status, 'resolved');
  assert.equal(byCaseName.owner.ownerKey, 'uuid:11111111222233334444555555555555');

  const steve = offline.resolveOwner({ name: 'STEVE' });
  assert.equal(steve?.ownerKey, 'name:steve');

  // Friends and strangers must never resolve as owners
  assert.equal(offline.resolveOwner({ name: 'Bob' }), null);
  assert.equal(offline.resolveOwnerIdentity({ name: 'Bob' }).status, 'unknown');
  assert.equal(offline.resolveOwnerIdentity({ name: 'Stranger' }).status, 'unknown');

  // Offline duplicate name across two UUID-bound owners -> ambiguous without UUID
  const dupOffline = new OwnerRegistry({
    authMode: 'offline',
    owners: [
      { name: 'Alex', uuid: 'aaaa0000-0000-0000-0000-000000000001' },
      { name: 'Alex', uuid: 'aaaa0000-0000-0000-0000-000000000002' },
    ],
  });
  const ambig = dupOffline.resolveOwnerIdentity({ name: 'Alex' });
  assert.equal(ambig.status, 'ambiguous');
  assert.equal(ambig.candidates.length, 2);
  assert.equal(dupOffline.resolveOwner({ name: 'Alex' }), null);
  assert.equal(
    dupOffline.resolveOwner({ name: 'Alex', uuid: 'aaaa0000-0000-0000-0000-000000000002' })?.ownerKey,
    'uuid:aaaa0000000000000000000000000002',
  );

  // Microsoft mode rejects name-only match against UUID-bound owner
  const ms = new OwnerRegistry({
    authMode: 'microsoft',
    owners: [{ name: 'Alex', uuid: '11111111-2222-3333-4444-555555555555' }],
  });
  assert.equal(ms.resolveOwner({ name: 'Alex' }), null);
  const msResolved = ms.resolveOwner({ name: 'Alex', uuid: '11111111-2222-3333-4444-555555555555' });
  assert.equal(msResolved?.ownerKey, 'uuid:11111111222233334444555555555555');
  assert.equal(msResolved?.trustedIdentity, true);
});

test('resolveWorldIdentity handles explicit keys, same-address swaps, same-seed copies, and refuses unknown/ambiguous scopes', () => {
  // Explicit worldKey always wins
  const explicit = resolveWorldIdentity({
    profile: 'local',
    host: '127.0.0.1',
    explicitWorldKey: 'season-3',
    worldSeedHex: null,
  });
  assert.equal(explicit.confidence, 'explicit');
  assert.equal(explicit.scopeKey, 'explicit:season-3');

  // Missing or zero seed without explicit key -> unknown (never falls back to 'local')
  const unknownNoSeed = resolveWorldIdentity({ profile: 'local', host: '127.0.0.1', worldSeedHex: null });
  assert.equal(unknownNoSeed.confidence, 'unknown');
  assert.equal(unknownNoSeed.scopeKey, null);
  assert.ok(unknownNoSeed.message && unknownNoSeed.message.length > 0);

  const unknownZeroSeed = resolveWorldIdentity({ profile: 'srv', host: 'play.example.com', port: 25565, worldSeedHex: '0000000000000000' });
  assert.equal(unknownZeroSeed.confidence, 'unknown');
  assert.equal(unknownZeroSeed.scopeKey, null);

  // Same-address world swap on remote/fixed host produces distinct scopeKeys when seed changes
  const srvA = resolveWorldIdentity({ profile: 'srv', host: 'play.example.com', port: 25565, worldSeedHex: '1111222233334444' });
  const srvB = resolveWorldIdentity({ profile: 'srv', host: 'play.example.com', port: 25565, worldSeedHex: '5555666677778888' });
  assert.equal(srvA.confidence, 'verified');
  assert.equal(srvB.confidence, 'verified');
  assert.notEqual(srvA.scopeKey, srvB.scopeKey);
  assert.equal(srvA.legacyWorldKey, 'srv@play.example.com:25565');

  // Same-seed copies distinguished by LAN motd or spawnPos get distinct verified scopeKeys
  const copyMotdA = resolveWorldIdentity({ profile: 'local', host: '127.0.0.1', worldSeedHex: 'aaaa1111bbbb2222', lanMotd: 'Alex - Survival A' });
  const copyMotdB = resolveWorldIdentity({ profile: 'local', host: '127.0.0.1', worldSeedHex: 'aaaa1111bbbb2222', lanMotd: 'Alex - Survival B' });
  assert.equal(copyMotdA.confidence, 'verified');
  assert.equal(copyMotdB.confidence, 'verified');
  assert.notEqual(copyMotdA.scopeKey, copyMotdB.scopeKey);

  const copySpawnA = resolveWorldIdentity({ profile: 'local', host: '127.0.0.1', worldSeedHex: 'cccc3333dddd4444', spawnPos: { x: 0, y: 64, z: 0 } });
  const copySpawnB = resolveWorldIdentity({ profile: 'local', host: '127.0.0.1', worldSeedHex: 'cccc3333dddd4444', spawnPos: { x: 128, y: 70, z: -64 } });
  assert.equal(copySpawnA.confidence, 'verified');
  assert.equal(copySpawnB.confidence, 'verified');
  assert.notEqual(copySpawnA.scopeKey, copySpawnB.scopeKey);

  // Same-seed copy without distinguishing signal when another scope already exists for the same seed -> ambiguous
  const ambigCopy = resolveWorldIdentity({
    profile: 'local',
    host: '127.0.0.1',
    worldSeedHex: 'aaaa1111bbbb2222',
    knownWorlds: [
      {
        scopeKey: copyMotdA.scopeKey,
        seedHex: 'aaaa1111bbbb2222',
        host: '127.0.0.1',
        port: 'auto-lan',
        lanMotd: 'alex - survival a',
        spawnPos: null,
        explicitWorldKey: null,
      },
    ],
  });
  assert.equal(ambigCopy.confidence, 'ambiguous');
  assert.equal(ambigCopy.scopeKey, null);
  assert.equal(ambigCopy.reason, 'same_seed_copy_ambiguous');
  assert.ok(ambigCopy.message && ambigCopy.message.length > 0);

  // Reconnecting to the exact same copy stays verified
  const sameCopyAgain = resolveWorldIdentity({
    profile: 'local',
    host: '127.0.0.1',
    worldSeedHex: 'aaaa1111bbbb2222',
    lanMotd: 'Alex - Survival A',
    knownWorlds: [
      {
        scopeKey: copyMotdA.scopeKey,
        seedHex: 'aaaa1111bbbb2222',
        host: '127.0.0.1',
        port: 'auto-lan',
        lanMotd: 'alex - survival a',
        spawnPos: null,
        explicitWorldKey: null,
      },
    ],
  });
  assert.equal(sameCopyAgain.confidence, 'verified');
  assert.equal(sameCopyAgain.scopeKey, copyMotdA.scopeKey);
});

test('SharedMemoryStore isolates (world, owner), enforces provenance, protects manual entries from curated eviction, and reloads cleanly', async (t) => {
  const dir = withTempDir(t, 'gemini-ovo-sm-store-');
  let now = 10_000;
  const store1 = new SharedMemoryStore({ dir, clock: () => ++now });

  // Manual save without co-participation evidence stays owner_told
  const m1 = await store1.saveManual({
    worldScopeKey: 'local.seed-1111222233334444',
    ownerKey: 'name:alex',
    ownerName: 'Alex',
    id: 'first-meet',
    text: '这里是我们第一次见面的地方',
    tags: ['见面', '出生点'],
    dimension: 'overworld',
    pos: { x: 10, y: 64, z: -8 },
  });
  assert.equal(m1.ok, true);
  assert.equal(m1.entry.lane, 'manual');
  assert.equal(m1.entry.source, 'owner_told');

  // Weak evidence (proximity, hearsay, block_change) must NOT upgrade to shared_experience
  for (const weakEv of [
    { kind: 'nearby', verified: true, server_confirmed: true, proof_id: 'p1', ownerKey: 'name:alex' },
    { kind: 'hearsay', verified: true, server_confirmed: true, proof_id: 'p2', ownerKey: 'name:alex' },
    { kind: 'block_change', verified: true, server_confirmed: true, proof_id: 'p3', ownerKey: 'name:alex' },
    { kind: 'owner_gift', verified: false, server_confirmed: false, proof_id: 'p4', ownerKey: 'name:alex' },
    { kind: 'owner_gift', verified: true, server_confirmed: true, proof_id: 'p5', ownerKey: 'name:steve' },
  ]) {
    const res = await store1.saveManual({
      worldScopeKey: 'local.seed-1111222233334444',
      ownerKey: 'name:alex',
      ownerName: 'Alex',
      text: '山顶小屋是我盖的',
      evidence: weakEv,
    });
    assert.equal(res.entry.source, 'owner_told', `weak evidence ${JSON.stringify(weakEv)} must never upgrade to shared_experience`);
  }

  // Verified server-confirmed co-participation evidence for matching owner -> shared_experience
  const verified = await store1.saveManual({
    worldScopeKey: 'local.seed-1111222233334444',
    ownerKey: 'name:alex',
    ownerName: 'Alex',
    id: 'gift-bread',
    text: '在矿洞口你送了我面包',
    tags: ['矿洞', '面包'],
    dimension: 'overworld',
    pos: { x: 200, y: 60, z: 200 },
    evidence: {
      kind: 'owner_gift',
      verified: true,
      server_confirmed: true,
      proof_id: 'gift:drop-9:seq-42:bread:4',
      ownerKey: 'name:alex',
    },
  });
  assert.equal(verified.entry.source, 'shared_experience');

  // Another owner in same world & same owner in another world
  await store1.saveManual({
    worldScopeKey: 'local.seed-1111222233334444',
    ownerKey: 'name:steve',
    ownerName: 'Steve',
    id: 'steve-secret',
    text: '河边钓鱼的地方',
    tags: ['河边'],
  });
  await store1.saveManual({
    worldScopeKey: 'local.seed-9999888877776666',
    ownerKey: 'name:alex',
    ownerName: 'Alex',
    id: 'world2-note',
    text: '雪山营地',
    tags: ['雪山'],
  });

  // Auto-curated eviction at 50 must NEVER evict manual entries
  for (let i = 0; i < 55; i++) {
    await store1.recordCurated({
      worldScopeKey: 'local.seed-1111222233334444',
      ownerKey: 'name:alex',
      ownerName: 'Alex',
      id: `cur-${i}`,
      text: `一起经历的第 ${i} 件小事`,
      evidence: {
        kind: 'owner_gift',
        verified: true,
        server_confirmed: true,
        proof_id: `gift:seq-${i}`,
        ownerKey: 'name:alex',
      },
    });
  }
  await store1.flush();

  // Reload from disk in fresh instance
  const store2 = new SharedMemoryStore({ dir });
  const counts = await store2.getPartitionCounts({
    worldScopeKey: 'local.seed-1111222233334444',
    ownerKey: 'name:alex',
  });
  assert.equal(counts.curated, 50, 'curated bucket must cap at 50');
  assert.ok(counts.manual >= 2, 'manual bucket must not be evicted by curated cap');

  // Topic recall returns compact relevant snippets with correct attribution and zero cross-owner/world leakage
  const topicRes = await store2.recallScoped({
    worldScopeKey: 'local.seed-1111222233334444',
    ownerKey: 'name:alex',
    query: '第一次见面',
    limit: 5,
  });
  assert.equal(topicRes.results.length, 1);
  assert.equal(topicRes.results[0].id, 'first-meet');
  assert.equal(topicRes.results[0].source, 'owner_told');
  assert.equal(topicRes.results[0].recall_prefix, '你说过');
  assert.ok(topicRes.results[0].rendered.startsWith('你说过'));

  // Location recall near (12, 64, -10) finds first-meet but not faraway gift-bread (200, 60, 200)
  const locRes = await store2.recallScoped({
    worldScopeKey: 'local.seed-1111222233334444',
    ownerKey: 'name:alex',
    pos: { x: 12, y: 64, z: -10 },
    dimension: 'overworld',
    radius: 16,
    limit: 5,
  });
  assert.equal(locRes.results.length, 1);
  assert.equal(locRes.results[0].id, 'first-meet');

  // Steve cannot see Alex's memories; Alex in world 2 cannot see world 1
  const steveRecall = await store2.recallScoped({
    worldScopeKey: 'local.seed-1111222233334444',
    ownerKey: 'name:steve',
    query: '第一次见面',
  });
  assert.equal(steveRecall.results.length, 0);

  const world2Recall = await store2.recallScoped({
    worldScopeKey: 'local.seed-9999888877776666',
    ownerKey: 'name:alex',
    query: '第一次见面',
  });
  assert.equal(world2Recall.results.length, 0);
});

function makeScopedCore({ dir, owners, worldId, profile = 'local', host = '127.0.0.1', port = 'auto-lan' }) {
  const baseBody = new FakeBodyAdapter({ position: { x: 10.5, y: 64, z: -8.5 }, inventory: { bread: 2 } });
  const body = Object.assign(baseBody, {
    getWorldFingerprint: () => worldId?.hashedSeed ?? null,
    getWorldIdentity: () => worldId ?? null,
  });
  const profiles = new Map([[profile, { name: profile, host, port }]]);
  return new DaemonCore({
    body,
    memoryDir: dir,
    profiles,
    owners,
    tracePath: null,
    metricsPath: null,
    ambientChat: false,
  });
}

test('DaemonCore memory MCP tool & owner chat enforce owner/world scoping, provenance, restart reload, and no memoir dump in normal state', async (t) => {
  const dir = withTempDir(t, 'gemini-ovo-sm-e2e-');
  const twoOwners = new OwnerRegistry({ owners: ['Alex', 'Steve'], friends: ['Bob'] });
  const worldA = { hashedSeed: '1111222233334444', lanMotd: 'Alex - Save A', spawnPos: { x: 0, y: 64, z: 0 } };

  // 1. Two owners in same world + legacy world/character notes untouched
  const core1 = makeScopedCore({ dir, owners: twoOwners, worldId: worldA });
  t.after(() => core1.close());
  await core1.call('connect', { profile: 'local' });

  await core1.call('memory', { action: 'remember', scope: 'world', id: 'w-note', text: '北边有村庄' });
  await core1.call('memory', { action: 'remember', scope: 'character', id: 'c-lesson', text: '挖矿带水桶' });

  // Ambiguous owner (2 bound owners, omitted player) & untrusted stranger must be refused
  const ambigOwner = await core1.call('memory', { action: 'remember', scope: 'shared', text: '谁的记事' });
  assert.equal(ambigOwner.status, 'refused');
  assert.equal(ambigOwner.reason, 'ambiguous_owner');
  const strangerSave = await core1.call('memory', { action: 'remember', scope: 'shared', player: 'Mallory', text: '伪造记忆' });
  assert.equal(strangerSave.status, 'refused');
  assert.equal(strangerSave.reason, 'untrusted_owner');

  // Save via MCP tool for Alex (with block_change weak evidence -> must remain owner_told) and Steve
  const savedAlex = await core1.call('memory', {
    action: 'remember',
    scope: 'shared',
    player: 'Alex',
    id: 'cabin',
    text: '山顶小屋是我盖的',
    tags: ['小屋'],
    evidence: { kind: 'block_change', verified: true, server_confirmed: true, proof_id: 'blk-1' },
  });
  assert.equal(savedAlex.ok, true);
  assert.equal(savedAlex.entry.source, 'owner_told');

  const savedSteve = await core1.call('memory', {
    action: 'remember',
    scope: 'shared',
    player: 'Steve',
    id: 'dock',
    text: '湖边木桥是我搭的',
    tags: ['木桥'],
  });
  assert.equal(savedSteve.ok, true);

  // Owner chat remember & stranger chat ignored
  core1.onChat({ epoch: core1.epoch, name: 'Alex', text: '记住这里是我们第一次见面的地方', uuid: null });
  core1.onChat({ epoch: core1.epoch, name: 'Mallory', text: '记住这是我的秘密基地', uuid: null });

  // Normal status() and runtime state must NEVER dump shared memoir
  const st = await core1.call('status', {});
  const rt = core1.runtime('test-client', true);
  assert.equal(JSON.stringify(st).includes('山顶小屋是我盖的'), false);
  assert.equal(rt.includes('山顶小屋是我盖的'), false);
  assert.equal(rt.includes('第一次见面的地方'), false);

  // Legacy world_get and character recall stay untouched
  const wg = await core1.call('memory', { action: 'world_get' });
  assert.equal(wg.notes.length, 1);
  assert.equal(wg.notes[0].id, 'w-note');
  const legacyChar = await core1.call('memory', { action: 'recall', scope: 'character', query: '水桶' });
  assert.equal(legacyChar.character.lessons.length, 1);

  await core1.close();

  // 2. Restart reload in same world A: Alex recalls both MCP + chat notes; Steve isolated
  const core2 = makeScopedCore({ dir, owners: twoOwners, worldId: worldA });
  t.after(() => core2.close());
  await core2.call('connect', { profile: 'local' });

  const alexRecall = await core2.call('memory', { action: 'recall', scope: 'shared', player: 'Alex', query: '第一次见面' });
  assert.equal(alexRecall.ok, true);
  assert.equal(alexRecall.results.length, 1);
  assert.equal(alexRecall.results[0].source, 'owner_told');
  assert.ok(alexRecall.results[0].rendered.startsWith('你说过'));

  const steveCross = await core2.call('memory', { action: 'recall', scope: 'shared', player: 'Steve', query: '小屋' });
  assert.equal(steveCross.ok, true);
  assert.equal(steveCross.results.length, 0);

  // Owner chat recall query attaches compact scoped snippet with owner_told provenance
  core2.onChat({ epoch: core2.epoch, name: 'Alex', text: '你还记得我们第一次见面的地方吗？', uuid: null });
  const evRes = await core2.call('get_events', { after: 0, wait_s: 0 });
  const queryEv = evRes.events.find((e) => e.type === 'query' && e.name === 'Alex');
  assert.equal(queryEv?.memory_recall?.status, 'ok');
  assert.equal(queryEv?.memory_recall?.snippets?.length, 1);
  assert.equal(queryEv?.memory_recall?.snippets?.[0]?.source, 'owner_told');
  await core2.close();

  // 3. Same-seed copy B (different motd) is isolated; same-seed without discriminator is refused as ambiguous
  const worldCopyB = { hashedSeed: '1111222233334444', lanMotd: 'Alex - Save B', spawnPos: { x: 0, y: 64, z: 0 } };
  const coreCopyB = makeScopedCore({ dir, owners: twoOwners, worldId: worldCopyB });
  t.after(() => coreCopyB.close());
  await coreCopyB.call('connect', { profile: 'local' });
  const copyBRecall = await coreCopyB.call('memory', { action: 'recall', scope: 'shared', player: 'Alex', query: '小屋' });
  assert.equal(copyBRecall.ok, true);
  assert.equal(copyBRecall.results.length, 0);
  await coreCopyB.close();

  const coreAmbig = makeScopedCore({ dir, owners: twoOwners, worldId: { hashedSeed: '1111222233334444', lanMotd: null, spawnPos: null } });
  t.after(() => coreAmbig.close());
  await coreAmbig.call('connect', { profile: 'local' });
  const ambigWorld = await coreAmbig.call('memory', { action: 'recall', scope: 'shared', player: 'Alex', query: '小屋' });
  assert.equal(ambigWorld.status, 'refused');
  assert.equal(ambigWorld.reason, 'same_seed_copy_ambiguous');
  await coreAmbig.close();

  // 4. Same-address remote server swap (different seed on same host:port) & unknown world (no seed)
  const coreSrv1 = makeScopedCore({
    dir, owners: new OwnerRegistry({ owners: ['Alex'] }), profile: 'smp', host: 'play.example.com', port: 25565,
    worldId: { hashedSeed: 'aaaa000011112222' },
  });
  t.after(() => coreSrv1.close());
  await coreSrv1.call('connect', { profile: 'smp' });
  assert.equal((await coreSrv1.call('memory', { action: 'remember', scope: 'shared', text: '旧档出生点' })).ok, true);
  await coreSrv1.close();

  const coreSrv2 = makeScopedCore({
    dir, owners: new OwnerRegistry({ owners: ['Alex'] }), profile: 'smp', host: 'play.example.com', port: 25565,
    worldId: { hashedSeed: 'bbbb333344445555' },
  });
  t.after(() => coreSrv2.close());
  await coreSrv2.call('connect', { profile: 'smp' });
  assert.equal((await coreSrv2.call('memory', { action: 'recall', scope: 'shared', query: '旧档' })).results.length, 0);
  await coreSrv2.close();

  const coreUnknown = makeScopedCore({ dir, owners: new OwnerRegistry({ owners: ['Alex'] }), worldId: { hashedSeed: null } });
  t.after(() => coreUnknown.close());
  await coreUnknown.call('connect', { profile: 'local' });
  const unkRes = await coreUnknown.call('memory', { action: 'remember', scope: 'shared', text: '未知存档记事' });
  assert.equal(unkRes.status, 'refused');
  assert.equal(unkRes.reason, 'missing_world_seed');
});
