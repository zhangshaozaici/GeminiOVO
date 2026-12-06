import test from 'node:test';
import assert from 'node:assert/strict';

import { isOwnerStopPhrase } from '../../dist/policy/index.js';
import { ContainerMemory } from '../../dist/body/inventory/container-memory.js';
import {
  ENDER_CHEST_GLOBAL_KEY,
  MemoryStore,
  WORLD_SCHEMA_MIGRATIONS,
  consolidateWorldContainers,
} from '../../dist/daemon/memory-store.js';
import { ReflexOrchestrator } from '../../dist/daemon/reflex-orchestrator.js';
import { OwnerChatController } from '../../dist/daemon/owner-chat.js';

test('#83: Ender chest shared singleton, idempotent migration, and double-chest ghost half cleanup', () => {
  // 1. ContainerMemory shares ender chest contents across positions and survives breaking one ender chest
  const cm = new ContainerMemory();
  cm.recordSnapshot({ epoch: 1, dimension: 'overworld', pos: { x: 1, y: 64, z: 1 }, containerType: 'ender_chest', slots: [{ name: 'diamond', count: 5 }] });
  cm.recordSnapshot({ epoch: 1, dimension: 'the_nether', pos: { x: 10, y: 60, z: 10 }, containerType: 'ender_chest', slots: [{ name: 'diamond', count: 8 }] });
  assert.equal(cm.get({ epoch: 1, dimension: 'overworld', pos: { x: 1, y: 64, z: 1 } }).slots[0].count, 8);
  // Breaking the overworld ender chest removes that physical pos but preserves global ender chest contents
  cm.invalidatePos({ epoch: 1, dimension: 'overworld', pos: { x: 1, y: 64, z: 1 } });
  assert.equal(cm.get({ epoch: 1, dimension: 'overworld', pos: { x: 1, y: 64, z: 1 } }), null);
  assert.equal(cm.getEnderChest(1).slots[0].count, 8);

  // 2. MemoryStore consolidates ender chests into 1 global entry and cleans up double-chest ghost half
  const ms = new MemoryStore({ dir: null });
  ms.syncContainerSnapshot({ worldKey: 'w1', dimension: 'overworld', pos: { x: 1, y: 64, z: 1 }, containerType: 'ender_chest', slots: [{ name: 'ender_pearl', count: 4 }], updatedAt: 100 });
  ms.syncContainerSnapshot({ worldKey: 'w1', dimension: 'the_nether', pos: { x: 5, y: 50, z: 5 }, containerType: 'ender_chest', slots: [{ name: 'ender_pearl', count: 6 }], updatedAt: 200 });
  // Merge two single chests into a double chest
  ms.syncContainerSnapshot({ worldKey: 'w1', dimension: 'overworld', pos: { x: 2, y: 64, z: 0 }, containerType: 'chest', slots: [{ name: 'oak_log', count: 10 }], updatedAt: 100 });
  ms.syncContainerSnapshot({ worldKey: 'w1', dimension: 'overworld', pos: { x: 3, y: 64, z: 0 }, containerType: 'chest', slots: [{ name: 'oak_log', count: 5 }], updatedAt: 110 });
  ms.syncContainerSnapshot({ worldKey: 'w1', dimension: 'overworld', pos: { x: 3, y: 64, z: 0 }, partnerPos: { x: 2, y: 64, z: 0 }, containerType: 'chest', slots: [{ name: 'oak_log', count: 15 }], updatedAt: 120 });

  const world = ms.getWorldSync('w1');
  const enderKeys = Object.keys(world.containers).filter((k) => k === ENDER_CHEST_GLOBAL_KEY || world.containers[k].containerType === 'ender_chest');
  assert.deepEqual(enderKeys, [ENDER_CHEST_GLOBAL_KEY]);
  assert.equal(world.containers[ENDER_CHEST_GLOBAL_KEY].positions.length, 2);
  assert.equal(world.containers[ENDER_CHEST_GLOBAL_KEY].items[0].count, 6);
  // Ghost half at (3,64,0) was cleaned up; canonical entry at (2,64,0) holds partnerPos (3,64,0)
  assert.equal(world.containers['overworld|3,64,0'], undefined);
  assert.deepEqual(world.containers['overworld|2,64,0'].partnerPos, { x: 3, y: 64, z: 0 });

  // 3. WORLD_SCHEMA_MIGRATIONS[1] / consolidateWorldContainers idempotently merges legacy duplicates
  const legacyDoc = {
    schemaVersion: 1,
    containers: {
      'overworld:1,64,1': { key: 'overworld:1,64,1', dimension: 'overworld', pos: { x: 1, y: 64, z: 1 }, containerType: 'ender_chest', items: [{ name: 'diamond', count: 2 }], last_seen: 10 },
      'the_nether:5,64,5': { key: 'the_nether:5,64,5', dimension: 'the_nether', pos: { x: 5, y: 64, z: 5 }, containerType: 'ender_chest', items: [{ name: 'diamond', count: 9 }], last_seen: 50 },
    },
  };
  const migrated = WORLD_SCHEMA_MIGRATIONS[1](legacyDoc);
  assert.equal(migrated.schemaVersion, 2);
  assert.deepEqual(Object.keys(migrated.containers), [ENDER_CHEST_GLOBAL_KEY]);
  assert.equal(migrated.containers[ENDER_CHEST_GLOBAL_KEY].items[0].count, 9);
  assert.deepEqual(consolidateWorldContainers(migrated.containers), migrated.containers);
});

test('#110: _syncProfileAnchorsAndPolicy propagates MemoryStore home into autonomy base anchor and body policy', () => {
  let savedAnchor = null;
  let savedPolicy = null;
  const stack = {
    setWorldProfile() {},
    setDimension() {},
    clearReturnIntent() {},
    clearAnchor() {},
    setAnchor(kind, entry) { if (kind === 'base') savedAnchor = entry; },
  };
  const orchestrator = new ReflexOrchestrator({
    getProfileMeta: () => ({ autoDefend: true }),
    profileHints: () => ({ home: { x: 120, y: 65, z: -40, dimension: 'overworld' } }),
    reflex: { stack },
    getBody: () => ({
      dimension: () => 'overworld',
      setAutonomyPolicy(pol) { savedPolicy = pol; },
    }),
  });
  orchestrator.syncProfileAnchorsAndPolicy('local');
  assert.deepEqual(savedAnchor.pos, { x: 120, y: 65, z: -40 });
  assert.equal(savedAnchor.source, 'memory');
  assert.deepEqual(savedPolicy.home, { x: 120, y: 65, z: -40, dimension: 'overworld' });
});

test('#115: owner-stop recognizes object-stop imperatives and ignores soft-dismissal + continuation overrides', () => {
  // Object-stop phrases must stop immediately
  for (const s of ['别挖矿了', '别砍树了', '别打怪了', '不要挖石头了', '先别采煤了', '算了']) {
    assert.equal(isOwnerStopPhrase(s), true, `expected stop: ${s}`);
  }
  // Soft dismissal followed by explicit continuation must NOT trigger emergency stop
  for (const s of ['算了，你继续挖吧', '算了，接着干吧', '没事，继续吧', '不用了，你照常挖', '别停，继续挖矿']) {
    assert.equal(isOwnerStopPhrase(s), false, `expected non-stop: ${s}`);
  }
});

test('#116: OwnerChatController defers inventory questions to brain with zero local template output', () => {
  const spoken = [];
  const chat = new OwnerChatController({
    getBody: () => ({ chat: (line) => spoken.push(line) }),
  });
  for (const text of ['包里有多少金苹果', '身上有金头盔吗', '包里有什么']) {
    const prep = chat.prepareOwnerQuery({ name: 'Alex', text }, { epoch: 1 });
    assert.deepEqual([prep.local_acked, prep.answered, prep.kind], [false, false, 'defer_to_brain'], text);
  }
  assert.deepEqual(spoken, []);
});
