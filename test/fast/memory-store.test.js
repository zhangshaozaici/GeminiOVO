import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, resolveWorldKey } from '../../dist/daemon/index.js';

async function withTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-ovo-mem-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('resolveWorldKey binds loopback LAN profiles stably and isolates remote servers by host:port', () => {
  assert.equal(resolveWorldKey({ profile: 'local', host: '127.0.0.1', port: 51234 }), 'local');
  assert.equal(resolveWorldKey({ profile: 'local', host: '127.0.0.1', port: 62345 }), 'local');
  assert.equal(resolveWorldKey({ profile: 'local', host: 'localhost', port: 'auto-lan' }), 'local');
  assert.equal(resolveWorldKey({ profile: 'smp', host: 'play.example.com', port: 25565 }), 'smp@play.example.com:25565');
  assert.equal(resolveWorldKey({ profile: 'local', host: '127.0.0.1', port: 25565, worldKey: 'season-2' }), 'season-2');
});

test('MemoryStore persists world + character layers across reload and enforces tombstones and last_seen', async (t) => {
  const dir = await withTempDir(t);
  let now = 1000;
  const store1 = new MemoryStore({ dir, clock: () => ++now });
  await store1.load({ worldKey: 'local', profile: 'local' });

  store1.markLandmark({ worldKey: 'local', id: 'home', kind: 'home', label: '主基地', pos: { x: 10, y: 64, z: -20 }, dimension: 'overworld' });
  store1.markLandmark({ worldKey: 'local', id: 'nether_gate', kind: 'portal', label: '下界门', pos: { x: 2, y: 70, z: -3 }, dimension: 'the_nether' });
  store1.syncContainerSnapshot({
    worldKey: 'local',
    dimension: 'overworld',
    pos: { x: 12, y: 64, z: -20 },
    title: 'Ore Chest',
    slots: [{ name: 'iron_ingot', count: 16 }, { name: 'coal', count: 32 }],
    updatedAt: 5000,
    stale: false,
  });
  store1.remember({ worldKey: 'local', profile: 'local', scope: 'character', id: 'lesson-lava', text: '挖到Y=-54小心岩浆湖' });
  store1.remember({ worldKey: 'local', profile: 'local', scope: 'character', id: 'lesson-drop', text: '旧规则' });
  store1.forget({ worldKey: 'local', profile: 'local', id: 'lesson-drop', scope: 'character' });
  const resurrect = store1.remember({ worldKey: 'local', profile: 'local', scope: 'character', id: 'lesson-drop', text: '试图复活' });
  assert.equal(resurrect.skipped, true);
  assert.equal(resurrect.reason, 'tombstoned');

  await store1.flush();

  const store2 = new MemoryStore({ dir });
  await store2.load({ worldKey: 'local', profile: 'local' });

  // Dimension isolation
  const overworld = store2.worldGet({ worldKey: 'local', dimension: 'overworld' });
  assert.deepEqual(overworld.home?.x, 10);
  assert.equal(overworld.landmarks.length, 1);
  assert.equal(overworld.containers.length, 1);
  assert.equal(overworld.containers[0].last_seen, 5000);
  assert.equal(overworld.containers[0].stale, true, 'persisted containers always reload as stale');

  const nether = store2.worldGet({ worldKey: 'local', dimension: 'the_nether' });
  assert.equal(nether.home, null, 'overworld home must not leak into the_nether');
  assert.equal(nether.landmarks.length, 1);
  assert.equal(nether.landmarks[0].id, 'nether_gate');

  const recalled = store2.recall({ worldKey: 'local', profile: 'local', scope: 'all', query: '岩浆' });
  assert.equal(recalled.character.lessons.length, 1);
  assert.equal(recalled.character.lessons[0].id, 'lesson-lava');

  // Tombstone survives reload
  const resurrectAfterReload = store2.remember({ worldKey: 'local', profile: 'local', scope: 'character', id: 'lesson-drop', text: '重启后试图复活' });
  assert.equal(resurrectAfterReload.skipped, true);
  assert.equal(resurrectAfterReload.reason, 'tombstoned');
});

test('MemoryStore serializes concurrent writes and never overwrites corrupt JSON files', async (t) => {
  const dir = await withTempDir(t);
  const store = new MemoryStore({ dir });
  await store.load({ worldKey: 'race', profile: 'race' });

  for (let i = 0; i < 12; i++) {
    store.remember({ worldKey: 'race', profile: 'race', scope: 'world', id: `n${i}`, text: `note ${i}` });
  }
  await store.flush();

  const reloaded = new MemoryStore({ dir });
  await reloaded.load({ worldKey: 'race', profile: 'race' });
  assert.equal(reloaded.worldGet({ worldKey: 'race' }).notes.length, 12);

  // Corrupt file must emit diagnostic warning and stay untouched on disk
  const corruptDir = join(dir, 'worlds');
  await mkdir(corruptDir, { recursive: true });
  const corruptFile = join(corruptDir, 'broken.json');
  const rawCorrupt = '{ not valid json !!!';
  await writeFile(corruptFile, rawCorrupt, 'utf8');

  const warnings = [];
  const safeStore = new MemoryStore({ dir, onWarning: (w) => warnings.push(w) });
  await safeStore.load({ worldKey: 'broken', profile: 'broken' });
  assert.ok(warnings.some((w) => w.code === 'memory_corrupt_json'));
  safeStore.remember({ worldKey: 'broken', profile: 'broken', scope: 'world', id: 'tmp1', text: 'in-memory only' });
  await safeStore.flush();
  assert.equal(await readFile(corruptFile, 'utf8'), rawCorrupt, 'corrupt original file must not be overwritten');
});

test('MemoryStore tracks stall counts and commitment evidence rules', async (t) => {
  const dir = await withTempDir(t);
  const store = new MemoryStore({ dir });
  await store.load({ worldKey: 'w1', profile: 'p1' });

  const s1 = store.recordStall({ worldKey: 'w1', targetKey: 'gather:diamond', inventorySig: 'iron_pickaxe:1', worldRevBucket: 2, reason: 'out_of_reach' });
  const s2 = store.recordStall({ worldKey: 'w1', targetKey: 'gather:diamond', inventorySig: 'iron_pickaxe:1', worldRevBucket: 2, reason: 'out_of_reach' });
  const s3 = store.recordStall({ worldKey: 'w1', targetKey: 'gather:diamond', inventorySig: 'iron_pickaxe:1', worldRevBucket: 2, reason: 'out_of_reach' });
  assert.equal(s1.stalled, false);
  assert.equal(s2.stalled, false);
  assert.equal(s3.stalled, true);
  assert.ok(store.isStallDeferred({ worldKey: 'w1', targetKey: 'gather:diamond', inventorySig: 'iron_pickaxe:1', worldRevBucket: 2 }));
  assert.equal(store.isStallDeferred({ worldKey: 'w1', targetKey: 'gather:diamond', inventorySig: 'diamond_pickaxe:1', worldRevBucket: 2 }), null);

  assert.throws(() => store.addCommitment('w1', { player: 'Rand', role: 'stranger', item: 'bread', count: 4 }), /owner or friend/i);
  const cm = store.addCommitment('w1', { player: 'Alice', role: 'friend', item: 'wheat', count: 8 });
  assert.equal(cm.status, 'open');
  assert.throws(() => store.fulfillCommitment('w1', cm.id, {}), /verified inventory_delta/i);
  const done = store.fulfillCommitment('w1', cm.id, { inventory_delta: { wheat: -8 } });
  assert.equal(done.status, 'fulfilled');
  await store.flush();
});
