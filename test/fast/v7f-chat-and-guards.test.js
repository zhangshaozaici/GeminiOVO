import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { OwnerChatController, classifyOwnerOrder } from '../../dist/daemon/owner-chat.js';
import { ContainerMemory } from '../../dist/body/inventory/container-memory.js';
import { shouldInvalidateContainerMemory } from '../../dist/body/protocol/bot-event-bridge.js';

function walkTsFiles(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkTsFiles(full));
    else if (ent.isFile() && ent.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

test('V7-F1 | intent-classifier recognizes avoidance verbs, named-mob directives, and rhetorical tactical corrections', async () => {
  // Modular file must exist after split
  assert.equal(fs.existsSync(path.resolve('src/daemon/chat/intent-classifier.ts')), true);

  for (const line of [
    '避开水坑',
    '先绕开那片岩浆',
    '绕过前面那个洞',
    '躲开点苦力怕',
    '远离熔岩',
    '遇到僵尸跑什么，怎么不直接打？',
    '碰到骷髅怎么不直接打',
    '见到蜘蛛直接打别跑',
    '遇到僵尸直接打',
  ]) {
    assert.equal(classifyOwnerOrder(line), 'directive', `expected directive for: ${line}`);
  }

  for (const line of ['你在吗', '挖到铁矿了吗', '身上有工具吗', '包里有什么']) {
    assert.equal(classifyOwnerOrder(line), null, `expected null for: ${line}`);
  }
});

test('V7-F2 | inventory-responder supports tool/weapon/furnace categories and never falls through to truncated overview on unknown specific items', () => {
  assert.equal(fs.existsSync(path.resolve('src/daemon/chat/inventory-responder.ts')), true);

  const chat = new OwnerChatController({
    getBody: () => ({
      snapshot: () => ({
        inventory: { cobblestone: 64, dirt: 48, gravel: 32, oak_planks: 16, furnace: 1 },
        emptySlots: 31,
      }),
    }),
  });

  // Asking about tools when carrying none must explicitly say no tools (not dump cobblestone/dirt)
  const toolReply = chat._summarizeInventory('身上有工具吗');
  assert.ok(toolReply && toolReply.includes('没有工具'), `expected explicit no-tool reply, got: ${toolReply}`);

  // Asking about furnace must report the furnace
  const furnaceReply = chat._summarizeInventory('包里有炉子吗');
  assert.ok(furnaceReply && furnaceReply.includes('熔炉'), `expected furnace reply, got: ${furnaceReply}`);

  // Asking about an unrecognized specific item must return null (not fall through to 4-item overview)
  const unknownReply = chat._summarizeInventory('包里有末影龙蛋吗');
  assert.equal(unknownReply, null, `expected null instead of truncated 4-item overview, got: ${unknownReply}`);

  // General overview still works when explicitly asked
  const overview = chat._summarizeInventory('包里有什么');
  assert.ok(overview && overview.includes('圆石'), `expected general overview, got: ${overview}`);
});

test('V7-F3 | OwnerChatController renders natural Chinese phrasing for OBJECTIVE_BLOCKED', () => {
  const now = 10_000;
  const chat = new OwnerChatController({
    clock: () => now,
    getBody: () => ({ snapshot: () => ({ pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20 }) }),
    getLastIssue: () => ({ reason: 'OBJECTIVE_BLOCKED', at: now - 1000 }),
  });
  const ctx = chat._snapshotContext();
  assert.ok(ctx.recentIssue, 'expected humanized recentIssue for OBJECTIVE_BLOCKED');
  assert.equal(ctx.recentIssue.includes('服务端确认'), false, `OBJECTIVE_BLOCKED must not say unconfirmed: ${ctx.recentIssue}`);
  assert.equal(ctx.recentIssue.includes('小状况卡了一下'), false, `OBJECTIVE_BLOCKED should have dedicated Chinese phrasing, got: ${ctx.recentIssue}`);
});

test('V7-F4 | Architecture guards: BROKEN_REPLACEMENT_BLOCKS single-source, no { ...op } clones in body/, container property flip gate', () => {
  // Guard 1: BROKEN_REPLACEMENT_BLOCKS single source of truth
  for (const rel of [
    'src/body/protocol/dig-763.ts',
    'src/body/placement-verifier.ts',
    'src/body/navigation/executor.ts',
  ]) {
    const src = fs.readFileSync(path.resolve(rel), 'utf8');
    assert.equal(
      /(?:const|let|var)\s+BROKEN_REPLACEMENT_BLOCKS\s*=/.test(src),
      false,
      `${rel} must not redeclare BROKEN_REPLACEMENT_BLOCKS locally`
    );
  }

  // Guard 2: Forbid `{ ...op` shallow clones in src/body/ (which would sever _mutationTracker)
  const bodyFiles = walkTsFiles(path.resolve('src/body'));
  const offenders = [];
  for (const file of bodyFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const lines = src.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      if (/\{\s*\.\.\.\s*op(?:\b|,|\s|\})/.test(trimmed)) {
        offenders.push(`${path.relative(process.cwd(), file)}:${i + 1}: ${trimmed}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `Found forbidden { ...op } shallow clones in src/body/: ${offenders.join('; ')}`);

  // Guard 3: Container property flip (barrel[open], furnace[lit], smoker[lit], blast_furnace[lit]) vs chest[type] invalidation gate
  assert.equal(shouldInvalidateContainerMemory({ prevName: 'barrel', prevProps: { open: false }, nextName: 'barrel', nextProps: { open: true }, knownType: 'barrel' }), false);
  assert.equal(shouldInvalidateContainerMemory({ prevName: 'furnace', prevProps: { lit: false }, nextName: 'furnace', nextProps: { lit: true }, knownType: 'furnace' }), false);
  assert.equal(shouldInvalidateContainerMemory({ prevName: 'smoker', prevProps: { lit: true }, nextName: 'smoker', nextProps: { lit: false }, knownType: 'smoker' }), false);
  assert.equal(shouldInvalidateContainerMemory({ prevName: 'blast_furnace', prevProps: { lit: false }, nextName: 'blast_furnace', nextProps: { lit: true }, knownType: 'blast_furnace' }), false);
  assert.equal(shouldInvalidateContainerMemory({ prevName: 'chest', prevProps: { type: 'single' }, nextName: 'chest', nextProps: { type: 'left' }, knownType: 'chest', partnerPos: null }), true);
  assert.equal(shouldInvalidateContainerMemory({ prevName: 'chest', prevProps: { type: 'left' }, nextName: 'chest', nextProps: { type: 'single' }, knownType: 'chest', partnerPos: { x: 1, y: 64, z: 0 } }), true);
  assert.equal(shouldInvalidateContainerMemory({ prevName: 'barrel', prevProps: { open: false }, nextName: 'air', nextProps: {}, knownType: 'barrel' }), true);

  // Verify ContainerMemory preserves entries unless explicitly invalidated
  const mem = new ContainerMemory({ maxEntries: 16 });
  mem.recordSnapshot({
    epoch: 1,
    dimension: 'overworld',
    pos: { x: 4, y: 64, z: 4 },
    containerType: 'barrel',
    title: 'Barrel',
    slots: [{ slot: 0, name: 'iron_ingot', count: 8 }],
  });
  assert.equal(mem.get({ epoch: 1, dimension: 'overworld', pos: { x: 4, y: 64, z: 4 } })?.slots[0]?.count, 8);
});
