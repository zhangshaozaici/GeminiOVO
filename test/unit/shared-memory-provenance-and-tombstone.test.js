import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DaemonCore, EventLog } from '../../dist/daemon/index.js';
import { BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const WORLD = 'a6-world';
const PLAYER = 'Alice';

function makeTempDir(t, prefix = 'ovo-a6-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function createRig(t, { dir = null, owners = [PLAYER], worldKey = WORLD } = {}) {
  let now = 100_000;
  const clock = () => now;
  const body = new FakeBodyAdapter({
    position: { x: 10, y: 64, z: 10 },
    blockPolicy: new BlockWritePolicy(),
    inventory: { dirt: 1 },
  });
  const core = new DaemonCore({
    body,
    clock,
    eventLog: new EventLog({ clock }),
    owners: new OwnerRegistry({ owners, authMode: 'offline' }),
    profileMeta: new Map([['local', { worldKey }]]),
    memoryDir: dir,
    tracePath: null,
    metricsPath: null,
    ambientChat: false,
  });
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await core.close();
    }
  };
  t.after(close);
  await core.call('connect', { profile: 'local' });
  return { core, body, close, mem: (args) => core.call('memory', args) };
}

test('R11: external remember rejects fabricated or unrelated proof_id as owner_told, and upgrades only matching local co-participation facts', async (t) => {
  const dir = makeTempDir(t);
  const rig = await createRig(t, { dir });

  // 1. No evidence -> owner_told
  const rNone = await rig.mem({ action: 'remember', scope: 'shared', player: PLAYER, text: '上次散步看到了彩虹' });
  assert.equal(rNone.entry.source, 'owner_told');

  // 2. Fabricated proof_id -> owner_told
  const rFake = await rig.mem({
    action: 'remember', scope: 'shared', player: PLAYER, text: '上次散步看到了彩虹',
    evidence: { kind: 'owner_gift', verified: true, server_confirmed: true, owner_key: 'name:alice', proof_id: 'does-not-exist' },
  });
  assert.equal(rFake.entry.source, 'owner_told');
  assert.equal(rFake.provenance_reason, 'unverified_external_proof');

  // 3. Record an actual local verified co-participation gift event in the same world & owner partition
  const scopeKey = `explicit:${WORLD}`;
  const realProof = 'gift:name:alice:diamond:2:spawn-99';
  const curated = await rig.core.sharedMemoryStore.recordCurated({
    worldScopeKey: scopeKey,
    ownerKey: 'name:alice',
    ownerName: PLAYER,
    kind: 'owner_gift',
    text: 'Alice送了我2个钻石',
    tags: ['diamond', '钻石', '礼物'],
    evidence: { kind: 'owner_gift', verified: true, server_confirmed: true, ownerKey: 'name:alice', evidence_key: realProof },
    meta: { item: 'diamond', count: 2 },
  });
  assert.equal(curated.ok, true);

  // 4. Real proof_id cited for UNRELATED story ("彩虹") -> stays owner_told
  const rUnrelated = await rig.mem({
    action: 'remember', scope: 'shared', player: PLAYER, id: 'unrelated-claim', text: '上次散步看到了彩虹',
    evidence: { kind: 'owner_gift', verified: true, server_confirmed: true, owner_key: 'name:alice', proof_id: realProof },
  });
  assert.equal(rUnrelated.entry.source, 'owner_told');
  assert.equal(rUnrelated.provenance_reason, 'local_proof_content_mismatch');

  // 5. Real proof_id cited for MATCHING gift memory -> upgrades to shared_experience
  const rMatch = await rig.mem({
    action: 'remember', scope: 'shared', player: PLAYER, id: 'matched-diamond-gift', text: '在矿洞口送了我钻石礼物',
    tags: ['钻石'],
    evidence: { kind: 'owner_gift', verified: true, server_confirmed: true, owner_key: 'name:alice', proof_id: realProof },
  });
  assert.equal(rMatch.entry.source, 'shared_experience');
});

test('R12: forgetting plaintext external IDs persists zero plaintext in tombstones, survives restart, isolates owners, and migrates legacy raw tombstones', async (t) => {
  const dir = makeTempDir(t);
  const plainId = '上次散步看到了彩虹';
  const rig1 = await createRig(t, { dir, owners: ['Alice', 'Bob'] });

  await rig1.mem({ action: 'remember', scope: 'shared', player: 'Alice', id: plainId, text: plainId });
  await rig1.mem({ action: 'remember', scope: 'shared', player: 'Bob', id: plainId, text: plainId });
  const f1 = await rig1.mem({ action: 'forget', scope: 'shared', player: 'Alice', id: plainId });
  assert.equal(f1.status, 'forgotten');
  await rig1.close();

  // Verify zero plaintext ID in ANY tombstone JSON on disk
  const jsonFiles = readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.json'));
  assert.ok(jsonFiles.length > 0);
  let partitionPath = null;
  for (const f of jsonFiles) {
    const full = join(dir, String(f));
    const doc = JSON.parse(readFileSync(full, 'utf8'));
    if (doc.tombstones) {
      assert.ok(!JSON.stringify(doc.tombstones).includes(plainId), `plaintext leaked into tombstones in ${f}`);
      if (doc.ownerKey === 'name:alice') partitionPath = full;
    }
  }
  assert.ok(partitionPath, 'expected Alice partition file');

  // Restart: repeat forget returns already_forgotten, re-save is blocked by tombstone, Bob's entry stays intact
  const rig2 = await createRig(t, { dir, owners: ['Alice', 'Bob'] });
  const f2 = await rig2.mem({ action: 'forget', scope: 'shared', player: 'Alice', id: plainId });
  assert.equal(f2.status, 'already_forgotten');
  const reSave = await rig2.mem({ action: 'remember', scope: 'shared', player: 'Alice', id: plainId, text: plainId });
  assert.equal(reSave.status, 'skipped');
  assert.equal(reSave.reason, 'tombstoned');
  const bobRecall = await rig2.mem({ action: 'recall', scope: 'shared', player: 'Bob', query: '彩虹' });
  assert.equal(bobRecall.results.length, 1);
  await rig2.close();

  // Legacy migration: inject raw plaintext ID into tombstones.ids on disk -> reloading migrates it to hashed id:*
  const legacyId = '旧版明文墓碑测试';
  const rawDoc = JSON.parse(readFileSync(partitionPath, 'utf8'));
  rawDoc.tombstones.ids.push(legacyId);
  writeFileSync(partitionPath, JSON.stringify(rawDoc, null, 2), 'utf8');

  const rig3 = await createRig(t, { dir, owners: ['Alice', 'Bob'] });
  const fLegacy = await rig3.mem({ action: 'forget', scope: 'shared', player: 'Alice', id: legacyId });
  assert.equal(fLegacy.status, 'already_forgotten');
  await rig3.close();

  const migratedDoc = JSON.parse(readFileSync(partitionPath, 'utf8'));
  assert.ok(!JSON.stringify(migratedDoc.tombstones).includes(legacyId), 'legacy plaintext tombstone must be migrated');
  assert.ok(migratedDoc.tombstones.ids.every((x) => /^id:[0-9a-f]{32}$/.test(x)));
});

test('N05: matching external tags or tampered counts cannot turn unrelated tales into shared_experience, and tombstoned proof is rejected', async (t) => {
  const dir = makeTempDir(t, 'ovo-n05-');
  const rig = await createRig(t, { dir });
  const scopeKey = `explicit:${WORLD}`;
  const proof = 'gift-n05-1';
  const local = await rig.core.sharedMemoryStore.recordCurated({
    worldScopeKey: scopeKey,
    ownerKey: 'name:alice',
    ownerName: PLAYER,
    kind: 'owner_gift',
    text: 'Alice gave me two diamonds',
    tags: ['diamond', 'gift'],
    meta: { item: 'diamond', count: 2 },
    evidence: { kind: 'owner_gift', verified: true, server_confirmed: true, ownerKey: 'name:alice', evidence_key: proof },
  });
  assert.equal(local.ok, true);

  // 1. Unrelated tale with matching tag ['diamond'] stays owner_told
  const tagged = await rig.mem({
    action: 'remember', scope: 'shared', player: PLAYER, id: 'n05-tagged',
    text: 'We built a railway in the sky',
    tags: ['diamond'],
    evidence: { kind: 'owner_gift', verified: true, server_confirmed: true, owner_key: 'name:alice', proof_id: proof },
  });
  assert.equal(tagged.entry.source, 'owner_told');
  assert.equal(tagged.provenance_reason, 'local_proof_content_mismatch');

  // 2. Claim citing real proof_id with tampered count (99 vs 2) stays owner_told
  const tampered = await rig.mem({
    action: 'remember', scope: 'shared', player: PLAYER, id: 'n05-tampered',
    text: 'Alice gave me 99 diamonds',
    evidence: { kind: 'owner_gift', verified: true, server_confirmed: true, owner_key: 'name:alice', proof_id: proof },
  });
  assert.equal(tampered.entry.source, 'owner_told');
  assert.equal(tampered.provenance_reason, 'local_proof_count_mismatch');

  // 3. Forgetting the local curated gift tombstones the proof so later remember cannot reuse it
  const fg = await rig.mem({ action: 'forget', scope: 'shared', player: PLAYER, id: local.entry.id });
  assert.equal(fg.status, 'forgotten');
  const afterForget = await rig.mem({
    action: 'remember', scope: 'shared', player: PLAYER, id: 'n05-after-forget',
    text: 'Alice gave me 2 diamonds',
    evidence: { kind: 'owner_gift', verified: true, server_confirmed: true, owner_key: 'name:alice', proof_id: proof },
  });
  assert.equal(afterForget.status, 'skipped');
  assert.equal(afterForget.reason, 'tombstoned');
});
