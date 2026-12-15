import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { DaemonCore } from '../../dist/daemon/index.js';
import { resolveWorldScope } from '../../dist/daemon/world-key.js';
import { OwnerProposalManager } from '../../dist/daemon/owner-proposals.js';
import {
  WorldProtectionStore,
  buildProtectionZoneDraft,
  formatRelativeProtectionRecap,
} from '../../dist/daemon/world-protection-store.js';

function makeTempDir(t, prefix = 'gemini-ovo-pz-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class FakeProtectionBody extends EventEmitter {
  constructor({ blockPolicy, seedHex = '0123456789abcdef', dimension = 'overworld', pos = { x: 100, y: 64, z: 200 } } = {}) {
    super();
    this.blockPolicy = blockPolicy ?? new BlockWritePolicy();
    this.seedHex = seedHex;
    this.dim = dimension;
    this.pos = pos;
    this.epoch = 0;
    this.profile = 'local';
    this.chats = [];
  }
  async connect(profile, epoch) { this.profile = profile; this.epoch = epoch; }
  async waitForSpawn() {}
  async disconnect() {}
  setEpoch(ep) { this.epoch = ep; }
  stopControls() { return true; }
  dimension() { return this.dim; }
  getWorldFingerprint() { return this.seedHex; }
  chat(line) { this.chats.push(line); }
  snapshot() {
    return { pos: { ...this.pos }, dimension: this.dim, health: 20, food: 20, inventory: {}, entities: [] };
  }
}

test('OwnerRegistry resolves canonical per-owner keys and isolates owners, friends, and strangers', () => {
  const offline = new OwnerRegistry({
    authMode: 'offline',
    owners: ['Alice', { name: 'Bob', uuid: '11111111-2222-3333-4444-555555555555' }],
    friends: ['Charlie'],
  });
  assert.equal(offline.resolveOwnerKey({ name: 'alice' }), 'name:alice');
  assert.equal(offline.resolveOwnerKey({ name: 'Bob' }), 'uuid:11111111222233334444555555555555');
  assert.notEqual(
    offline.resolveOwnerKey({ name: 'Alice' }),
    offline.resolveOwnerKey({ name: 'Bob' }),
  );
  assert.equal(offline.resolveOwnerKey({ name: 'Charlie' }), null);
  assert.equal(offline.resolveOwnerKey({ name: 'Stranger' }), null);

  const ms = new OwnerRegistry({
    authMode: 'microsoft',
    owners: [{ name: 'Alice', uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }],
  });
  assert.equal(ms.resolveOwnerKey({ name: 'Alice' }), null);
  assert.equal(
    ms.resolveOwnerKey({ name: 'Alice', uuid: 'AAAAaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }),
    'uuid:aaaaaaaabbbbccccddddeeeeeeeeeeee',
  );
});

test('resolveWorldScope distinguishes verifiable world identities from ambiguous bare loopback fallback', () => {
  const bySeed = resolveWorldScope({ profile: 'local', host: '127.0.0.1', worldSeedHex: '0123456789abcdef' });
  assert.deepEqual(bySeed, { worldKey: 'local.seed-0123456789abcdef', verified: true, reason: 'seed' });

  const ambiguous = resolveWorldScope({ profile: 'local', host: '127.0.0.1', worldSeedHex: null });
  assert.deepEqual(ambiguous, { worldKey: 'local', verified: false, reason: 'unverified_loopback' });

  const zeroSeed = resolveWorldScope({ profile: 'local', host: 'localhost', worldSeedHex: '0000000000000000' });
  assert.equal(zeroSeed.verified, false);

  const explicit = resolveWorldScope({ profile: 'local', host: '127.0.0.1', worldKey: 'survival-main' });
  assert.deepEqual(explicit, { worldKey: 'survival-main', verified: true, reason: 'explicit' });

  const remote = resolveWorldScope({ profile: 'smp', host: 'play.example.com', port: 25565 });
  assert.deepEqual(remote, { worldKey: 'smp@play.example.com:25565', verified: true, reason: 'remote' });
});

test('BlockWritePolicy enforces world+dimension protection zones on inside/boundary/outside without relaxing local bans', () => {
  const policy = new BlockWritePolicy();
  policy.addProtectedRegion({
    id: 'local-ban',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: 100, y: 60, z: 100 },
    max: { x: 104, y: 68, z: 104 },
  });
  policy.setWorldScope({ worldKey: 'local.seed-0123456789abcdef', verified: true });
  policy.setWorldProtectionZones([
    {
      id: 'home-1',
      worldKey: 'local.seed-0123456789abcdef',
      dimension: 'overworld',
      label: '家',
      min: { x: 0, y: 60, z: 0 },
      max: { x: 10, y: 70, z: 10 },
    },
  ]);

  // Inside & on-boundary writes are denied
  for (const pos of [{ x: 5, y: 65, z: 5 }, { x: 0, y: 60, z: 0 }, { x: 10, y: 70, z: 10 }]) {
    const dig = policy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'overworld', pos, isTargetEmpty: false });
    assert.equal(dig.allowed, false);
    assert.equal(dig.code, 'PROTECTED_REGION');
    const place = policy.checkWrite({ action: 'place', worldProfile: 'local', dimension: 'overworld', pos, isTargetEmpty: true });
    assert.equal(place.allowed, false);
    assert.equal(place.code, 'PROTECTED_REGION');
  }

  // Immediately outside boundary is allowed
  const outside = { x: 11, y: 65, z: 5 };
  assert.equal(policy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'overworld', pos: outside, isTargetEmpty: false }).allowed, true);
  assert.equal(policy.checkWrite({ action: 'place', worldProfile: 'local', dimension: 'overworld', pos: outside, isTargetEmpty: true }).allowed, true);
  assert.equal(policy.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: outside, bufferRadius: 1, blockName: 'lever' }).allowed, true);

  // Inside confirmed home zone: wooden door allowed, mechanism & unlisted container denied
  const inside = { x: 5, y: 64, z: 5 };
  assert.equal(policy.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: inside, actionKind: 'door', blockName: 'oak_door' }).allowed, true);
  const leverUse = policy.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: inside, actionKind: 'mechanism', blockName: 'lever' });
  assert.equal(leverUse.allowed, false);
  assert.equal(leverUse.code, 'PROTECTED_REGION');
  const chestUse = policy.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: inside, actionKind: 'container', blockName: 'chest' });
  assert.equal(chestUse.allowed, false);

  // Different dimension or different worldKey does NOT leak the zone
  assert.equal(policy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'the_nether', pos: inside, isTargetEmpty: false }).allowed, true);
  assert.equal(policy.checkWrite({ action: 'dig', worldProfile: 'local', worldKey: 'local.seed-fedcba9876543210', dimension: 'overworld', pos: inside, isTargetEmpty: false }).allowed, true);

  // Local profile hard ban ALWAYS wins, even for doors, even if a world zone overlaps it
  policy.setWorldProtectionZones([
    {
      id: 'home-overlap',
      worldKey: 'local.seed-0123456789abcdef',
      dimension: 'overworld',
      label: 'Overlap',
      min: { x: 98, y: 58, z: 98 },
      max: { x: 106, y: 70, z: 106 },
    },
  ]);
  const bannedDoor = policy.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 102, y: 64, z: 102 }, actionKind: 'door', blockName: 'oak_door' });
  assert.equal(bannedDoor.allowed, false);
  assert.equal(bannedDoor.code, 'PROTECTED_REGION');
});

test('buildProtectionZoneDraft requires height/clear bounds and public recap hides raw home coordinates', () => {
  const missingHeight = buildProtectionZoneDraft({
    center: { x: 1234, y: 71, z: -5678 },
    radius: 8,
    dimension: 'overworld',
  });
  assert.equal(missingHeight.ok, false);
  assert.equal(missingHeight.needsClarification, true);
  assert.equal(missingHeight.reason, 'missing_height');

  const unclear = buildProtectionZoneDraft({ center: { x: 1234, y: 71, z: -5678 }, dimension: 'overworld' });
  assert.equal(unclear.ok, false);
  assert.equal(unclear.reason, 'unclear_bounds');

  const ambiguous = buildProtectionZoneDraft({ ambiguousTarget: true, radius: 6, down: 2, up: 6, dimension: 'overworld' });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.reason, 'ambiguous_target');

  const byCenter = buildProtectionZoneDraft({
    center: { x: 1234, y: 71, z: -5678 },
    radius: 8,
    down: 3,
    up: 6,
    label: '主屋',
    dimension: 'overworld',
  });
  assert.equal(byCenter.ok, true);
  assert.deepEqual(byCenter.draft.min, { x: 1226, y: 68, z: -5686 });
  assert.deepEqual(byCenter.draft.max, { x: 1242, y: 77, z: -5670 });
  const recapCenter = formatRelativeProtectionRecap(byCenter.draft);
  assert.ok(!recapCenter.includes('1234') && !recapCenter.includes('-5678') && !recapCenter.includes('71'));
  assert.ok(recapCenter.includes('8') && recapCenter.includes('3') && recapCenter.includes('6'));

  const byCorners = buildProtectionZoneDraft({
    cornerA: { x: 1240, y: 75, z: -5670 },
    cornerB: { x: 1230, y: 69, z: -5680 },
    label: '仓库区',
    dimension: 'overworld',
  });
  assert.equal(byCorners.ok, true);
  assert.deepEqual(byCorners.draft.min, { x: 1230, y: 69, z: -5680 });
  assert.deepEqual(byCorners.draft.max, { x: 1240, y: 75, z: -5670 });
  const recapCorners = formatRelativeProtectionRecap(byCorners.draft);
  assert.ok(!recapCorners.includes('1230') && !recapCorners.includes('1240') && !recapCorners.includes('-5680'));
});

test('OwnerProposalManager enforces single pending per owner, supersede, reject, duplicate, epoch/world & casual chat guards', () => {
  const mgr = new OwnerProposalManager();
  const w1 = 'local.seed-0123456789abcdef';
  const p1 = mgr.propose({
    ownerKey: 'name:alice',
    ownerName: 'Alice',
    worldKey: w1,
    worldVerified: true,
    dimension: 'overworld',
    epoch: 1,
    kind: 'detour',
    subject: '收麦子',
    summary: '顺路收麦子？',
    payload: { task: 'wheat' },
  });
  assert.equal(p1.proposal.status, 'pending');
  assert.equal(p1.superseded, null);

  // Newer proposal for same owner supersedes older one
  const p2 = mgr.propose({
    ownerKey: 'name:alice',
    ownerName: 'Alice',
    worldKey: w1,
    worldVerified: true,
    dimension: 'overworld',
    epoch: 1,
    kind: 'protection_zone',
    subject: '圈家保护区',
    summary: '保护区提议（家）',
    payload: { zoneId: 'home-1' },
  });
  assert.equal(p2.superseded?.id, p1.proposal.id);
  assert.equal(p2.superseded?.status, 'superseded');
  assert.equal(mgr.getPending('name:alice')?.id, p2.proposal.id);

  // Casual chat, different owner, wrong world, old proposal ID, and cross-kind bare "行" do NOT confirm p2
  assert.equal(mgr.handleReply({ ownerKey: 'name:alice', text: '今天天气真好', worldKey: w1, worldVerified: true, epoch: 1 }).outcome, 'ignored');
  assert.equal(mgr.handleReply({ ownerKey: 'name:bob', text: '确认', worldKey: w1, worldVerified: true, epoch: 1 }).reason, 'no_pending_for_owner');
  assert.equal(mgr.handleReply({ ownerKey: 'name:alice', text: '确认', worldKey: 'local.seed-other00000000001', worldVerified: true, epoch: 1 }).reason, 'world_mismatch');
  assert.equal(mgr.handleReply({ ownerKey: 'name:alice', text: '确认', worldKey: w1, worldVerified: true, epoch: 2 }).reason, 'session_expired');
  assert.equal(mgr.handleReply({ ownerKey: 'name:alice', text: `确认 ${p1.proposal.id}`, worldKey: w1, worldVerified: true, epoch: 1 }).reason, 'proposal_superseded');
  assert.equal(mgr.handleReply({ ownerKey: 'name:alice', text: '行', worldKey: w1, worldVerified: true, epoch: 1 }).reason, 'ambiguous_after_supersede');
  assert.equal(mgr.handleReply({ ownerKey: 'name:alice', text: '收麦子行', worldKey: w1, worldVerified: true, epoch: 1 }).reason, 'superseded_proposal');
  assert.equal(mgr.getPending('name:alice')?.status, 'pending');

  // Explicit confirmation targeting the active protection zone succeeds once; duplicate reply is rejected
  const ok = mgr.handleReply({ ownerKey: 'name:alice', text: '确认保护区', worldKey: w1, worldVerified: true, epoch: 1 });
  assert.equal(ok.outcome, 'confirmed');
  assert.equal(ok.proposal?.id, p2.proposal.id);
  const dup = mgr.handleReply({ ownerKey: 'name:alice', text: '确认保护区', worldKey: w1, worldVerified: true, epoch: 1 });
  assert.equal(dup.outcome, 'duplicate');
  assert.equal(dup.reason, 'already_confirmed');

  // Explicit rejection + duplicate reply after rejection
  const p3 = mgr.propose({
    ownerKey: 'name:alice',
    ownerName: 'Alice',
    worldKey: w1,
    worldVerified: true,
    dimension: 'overworld',
    epoch: 1,
    kind: 'protection_zone',
    subject: '仓库保护区',
    summary: '保护区提议（仓库）',
    payload: { zoneId: 'barn-1' },
  });
  const rej = mgr.handleReply({ ownerKey: 'name:alice', text: '不用了', worldKey: w1, worldVerified: true, epoch: 1 });
  assert.equal(rej.outcome, 'rejected');
  assert.equal(rej.proposal?.id, p3.proposal.id);
  const afterRej = mgr.handleReply({ ownerKey: 'name:alice', text: '确认', worldKey: w1, worldVerified: true, epoch: 1 });
  assert.equal(afterRej.outcome, 'duplicate');
  assert.equal(afterRej.reason, 'already_rejected');

  // Epoch bump invalidates pending proposals
  mgr.propose({
    ownerKey: 'name:alice',
    ownerName: 'Alice',
    worldKey: w1,
    worldVerified: true,
    dimension: 'overworld',
    epoch: 1,
    kind: 'protection_zone',
    subject: '新家',
    summary: '保护区提议（新家）',
    payload: { zoneId: 'home-2' },
  });
  const expired = mgr.invalidateForEpoch(2);
  assert.equal(expired.length, 1);
  assert.equal(mgr.getPending('name:alice'), null);
});

test('WorldProtectionStore persists confirmed zones per worldKey and dimension across restart', async (t) => {
  const dir = makeTempDir(t);
  const w1 = 'local.seed-0123456789abcdef';
  const w2 = 'local.seed-fedcba9876543210';
  const store1 = new WorldProtectionStore({ dir });
  await store1.loadWorld(w1);
  await store1.upsertZone(w1, {
    id: 'home-ow',
    worldKey: w1,
    dimension: 'overworld',
    label: '主屋',
    min: { x: 0, y: 60, z: 0 },
    max: { x: 10, y: 70, z: 10 },
    confirmedBy: 'name:alice',
    confirmedAt: 1000,
  });
  await store1.flush();

  // Restart with a fresh store instance
  const store2 = new WorldProtectionStore({ dir });
  await store2.loadWorld(w1);
  await store2.loadWorld(w2);
  assert.equal(store2.listZones(w1, { dimension: 'overworld' }).length, 1);
  assert.equal(store2.listZones(w1, { dimension: 'the_nether' }).length, 0);
  assert.equal(store2.listZones(w2, { dimension: 'overworld' }).length, 0);
});

test('DaemonCore MCP memory & owner chat flow: proposal-only home mark, confirm/reject/duplicate/supersede, restart persistence & profiles immutability', async (t) => {
  const dir = makeTempDir(t);
  const profilesFile = join(dir, 'profiles.json');
  const initialProfilesText = JSON.stringify({ defaultProfile: 'local', profiles: { local: { owners: ['Alice', 'Bob'] } } }, null, 2);
  writeFileSync(profilesFile, initialProfilesText, 'utf8');

  const localPolicy = new BlockWritePolicy();
  localPolicy.addProtectedRegion({
    id: 'local-hard-ban',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: 500, y: 60, z: 500 },
    max: { x: 505, y: 68, z: 505 },
  });
  const body = new FakeProtectionBody({ blockPolicy: localPolicy, seedHex: '0123456789abcdef', pos: { x: 100, y: 64, z: 200 } });
  const owners = new OwnerRegistry({ owners: ['Alice', 'Bob'], friends: ['FriendA'], authMode: 'offline' });
  const core = new DaemonCore({ body, owners, memoryDir: dir, ambientChat: false });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // 1. mark_landmark for home with missing height ONLY requests clarification; policy unchanged
  const marked = await core.call('memory', {
    action: 'mark_landmark',
    id: 'home',
    kind: 'home',
    pos: { x: 100, y: 64, z: 200 },
    meta: { radius: 6 },
    player: 'Alice',
  });
  assert.equal(marked.protection_proposal?.status, 'needs_clarification');
  assert.equal(marked.protection_proposal?.reason, 'missing_height');
  assert.equal(localPolicy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'overworld', pos: { x: 100, y: 64, z: 200 }, isTargetEmpty: false }).allowed, true);

  // 2. Propose zone via MCP memory(action='protection', op='propose'): still pending, recap hides coords
  const prop1 = await core.call('memory', {
    action: 'protection',
    op: 'propose',
    player: 'Alice',
    label: '主屋',
    pos: { x: 100, y: 64, z: 200 },
    meta: { radius: 4, down: 2, up: 5 },
  });
  assert.equal(prop1.status, 'pending');
  assert.ok(!prop1.recap.includes('100') && !prop1.recap.includes('200'));
  assert.equal(localPolicy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'overworld', pos: { x: 100, y: 64, z: 200 }, isTargetEmpty: false }).allowed, true);

  // 3. Supersede with newer proposal for Alice (radius 8, down 2, up 6)
  const prop2 = await core.call('memory', {
    action: 'protection',
    op: 'propose',
    player: 'Alice',
    label: '主屋扩大',
    pos: { x: 100, y: 64, z: 200 },
    meta: { radius: 8, down: 2, up: 6 },
  });
  assert.equal(prop2.status, 'pending');
  assert.equal(prop2.superseded_proposal_id, prop1.proposal_id);

  // 4. Stranger, friend, Bob (another owner), casual chat, and stale prop1 ID MUST NOT confirm
  body.emit('chat', { epoch: core.epoch, name: 'Stranger', text: '确认' });
  body.emit('chat', { epoch: core.epoch, name: 'FriendA', text: '确认' });
  body.emit('chat', { epoch: core.epoch, name: 'Bob', text: '确认' });
  body.emit('chat', { epoch: core.epoch, name: 'Alice', text: '今天天气真好' });
  body.emit('chat', { epoch: core.epoch, name: 'Alice', text: `确认 ${prop1.proposal_id}` });
  assert.equal(localPolicy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'overworld', pos: { x: 108, y: 64, z: 200 }, isTargetEmpty: false }).allowed, true);

  // 5. Alice explicitly confirms prop2 -> active immediately, duplicate reply ignored, profiles.json untouched
  body.emit('chat', { epoch: core.epoch, name: 'Alice', text: '确认' });
  assert.equal(localPolicy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'overworld', pos: { x: 108, y: 64, z: 200 }, isTargetEmpty: false }).allowed, false);
  assert.equal(localPolicy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'overworld', pos: { x: 109, y: 64, z: 200 }, isTargetEmpty: false }).allowed, true);
  body.emit('chat', { epoch: core.epoch, name: 'Alice', text: '确认' });
  assert.ok(core.events.rows.some((r) => r.event.type === 'proposal_reply_rejected' && r.event.reason === 'already_confirmed'));
  assert.equal(readFileSync(profilesFile, 'utf8'), initialProfilesText);

  // 6. Query effective zones via MCP & verify in-game owner proposal only creates pending (then reject)
  const listed = await core.call('memory', { action: 'protection', op: 'list' });
  assert.equal(listed.world_verified, true);
  assert.equal(listed.zones.length, 1);
  assert.deepEqual(listed.zones[0].min, { x: 92, y: 62, z: 192 });
  assert.deepEqual(listed.zones[0].max, { x: 108, y: 70, z: 208 });

  body.emit('chat', { epoch: core.epoch, name: 'Bob', text: '把 (0,64,0) 到 (4,68,4) 设为保护区' });
  assert.equal(localPolicy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'overworld', pos: { x: 2, y: 65, z: 2 }, isTargetEmpty: false }).allowed, true);
  body.emit('chat', { epoch: core.epoch, name: 'Bob', text: '算了' });
  assert.equal(localPolicy.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'overworld', pos: { x: 2, y: 65, z: 2 }, isTargetEmpty: false }).allowed, true);
  await core.close();

  // 7. Restart DaemonCore on same memoryDir: same world+dim persists; other world & unverified loopback do NOT inherit it
  const policyAfter = new BlockWritePolicy();
  const bodySame = new FakeProtectionBody({ blockPolicy: policyAfter, seedHex: '0123456789abcdef' });
  const coreSame = new DaemonCore({ body: bodySame, owners, memoryDir: dir, ambientChat: false });
  t.after(() => coreSame.close());
  await coreSame.call('connect', { profile: 'local' });
  assert.equal(policyAfter.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'overworld', pos: { x: 108, y: 64, z: 200 }, isTargetEmpty: false }).allowed, false);
  assert.equal(policyAfter.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'the_nether', pos: { x: 108, y: 64, z: 200 }, isTargetEmpty: false }).allowed, true);

  const policyUnverified = new BlockWritePolicy();
  const bodyUnverified = new FakeProtectionBody({ blockPolicy: policyUnverified, seedHex: null });
  const coreUnverified = new DaemonCore({ body: bodyUnverified, owners, memoryDir: dir, ambientChat: false });
  t.after(() => coreUnverified.close());
  await coreUnverified.call('connect', { profile: 'local' });
  const unvList = await coreUnverified.call('memory', { action: 'protection', op: 'list' });
  assert.equal(unvList.world_verified, false);
  assert.equal(unvList.zones.length, 0);
  assert.equal(policyUnverified.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'overworld', pos: { x: 108, y: 64, z: 200 }, isTargetEmpty: false }).allowed, true);
});
