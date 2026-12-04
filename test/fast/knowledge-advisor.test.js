import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SURVIVAL_KNOWLEDGE_CARDS,
  SURVIVAL_RULES_1201,
  isOreYDeviated,
  matchKnowledgeTriggers,
  resolveOreYBand,
} from '../../dist/contracts/index.js';
import { KnowledgeAdvisor, DEFAULT_ADVISORY_MAX_BYTES } from '../../dist/daemon/knowledge-advisor.js';
import { MemoryStore, MAX_HABITS } from '../../dist/daemon/memory-store.js';
import { DaemonCore } from '../../dist/daemon/daemon-core.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { PLAYBOOK_MODULES, createHelpers } from '../../dist/runner/playbooks/index.js';

test('all 20 knowledge cards carry micro <= 85 chars and valid trigger metadata without underwater-ore rule', () => {
  assert.equal(SURVIVAL_KNOWLEDGE_CARDS.length, 20);
  for (const card of SURVIVAL_KNOWLEDGE_CARDS) {
    assert.equal(typeof card.micro, 'string');
    assert.ok(card.micro.length > 0 && card.micro.length <= 85, `${card.id} micro too long: ${card.micro.length}`);
    assert.ok(card.triggers && typeof card.triggers === 'object', `${card.id} missing triggers`);
    assert.ok(card.priority >= 1 && card.priority <= 3);
    assert.ok(card.cooldownMs > 0);
    assert.ok(!card.micro.includes('尽量不要挖水里的矿物'));
  }
  assert.equal(SURVIVAL_RULES_1201.REGEN_MIN_FOOD, 18);
  assert.equal(resolveOreYBand('deepslate_diamond_ore')?.bestY, -59);
  assert.equal(isOreYDeviated('diamond', 12, 'overworld')?.deviated, true);
  assert.equal(isOreYDeviated('diamond', -58, 'overworld')?.deviated, false);
});

test('KnowledgeAdvisor triggers on death, vital_emergency, queue_paused, decision_needed and enforces <= 180 B & cooldown', () => {
  let now = 1_000_000;
  const advisor = new KnowledgeAdvisor({ clock: () => now });

  const deathAdv = advisor.advise({
    eventType: 'death',
    snapshot: { dimension: 'overworld', pos: { x: 0, y: 64, z: 0 }, health: 0, food: 10 },
    epoch: 1,
    now,
  });
  assert.ok(Array.isArray(deathAdv) && deathAdv.length >= 1 && deathAdv.length <= 2);
  assert.ok(deathAdv.some((a) => a.id === 'starter_death_recovery'));
  assert.ok(Buffer.byteLength(JSON.stringify(deathAdv), 'utf8') <= DEFAULT_ADVISORY_MAX_BYTES);

  // Cooldown suppresses immediate duplicate in same epoch & dimension
  const dupDeath = advisor.advise({
    eventType: 'death',
    snapshot: { dimension: 'overworld', pos: { x: 0, y: 64, z: 0 }, health: 0, food: 10 },
    epoch: 1,
    now: now + 5_000,
  });
  assert.equal(dupDeath, undefined);

  // Vital emergency (lava)
  const lavaAdv = advisor.advise({
    eventType: 'vital_emergency',
    hazard: 'lava',
    snapshot: { dimension: 'overworld', pos: { x: 0, y: -50, z: 0 }, health: 8, food: 18 },
    epoch: 1,
    now,
  });
  assert.ok(lavaAdv?.some((a) => a.id === 'mining_lava_safety'));
  assert.ok(Buffer.byteLength(JSON.stringify(lavaAdv), 'utf8') <= DEFAULT_ADVISORY_MAX_BYTES);

  // Ore Y deviation on decision_needed (gather diamond at Y=12)
  const oreAdv = advisor.advise({
    eventType: 'decision_needed',
    playbook: 'gather',
    params: { target: 'diamond_ore' },
    failureReason: 'no_targets_found',
    snapshot: { dimension: 'overworld', pos: { x: 10, y: 12, z: 10 }, health: 20, food: 20 },
    epoch: 1,
    now,
  });
  assert.ok(oreAdv?.some((a) => a.id === 'mining_y_distribution_1201'));
  assert.ok(oreAdv[0].tip.includes('-59'));
  assert.ok(Buffer.byteLength(JSON.stringify(oreAdv), 'utf8') <= DEFAULT_ADVISORY_MAX_BYTES);

  // Queue paused on needs_tool
  const toolAdv = advisor.advise({
    eventType: 'queue_paused',
    failureReason: 'needs_tool',
    snapshot: { dimension: 'overworld', pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20 },
    epoch: 1,
    now,
  });
  assert.ok(toolAdv?.some((a) => a.id === 'starter_tools_progression'));
});

test('KnowledgeAdvisor prioritizes character.lessons over static cards and respects forgottenIds', () => {
  const advisor = new KnowledgeAdvisor();
  const characterMemory = {
    lessons: [
      { id: 'lesson_nether_lava', kind: 'lesson', text: '进下界先带抗火药水与圆石护门', tags: ['the_nether', 'dimension'] },
    ],
    habits: {},
    forgottenIds: ['nether_portal_survival'],
  };
  const adv = advisor.advise({
    eventType: 'dimension',
    snapshot: { dimension: 'the_nether', pos: { x: 0, y: 64, z: 0 }, equipment: {} },
    tactical: { dimension: 'the_nether', hasGoldArmor: false },
    characterMemory,
    epoch: 2,
    now: 5000,
  });
  assert.ok(Array.isArray(adv) && adv.length === 1);
  assert.equal(adv[0].id, 'lesson_nether_lava');
  assert.equal(adv[0].src, 'lesson');
  assert.ok(!adv.some((a) => a.id === 'nether_portal_survival'));
});

test('MemoryStore habits cap at MAX_HABITS=64 and forget() clears habits[cardId] cleanly', () => {
  let now = 10_000;
  const store = new MemoryStore({ dir: null, clock: () => now });
  for (let i = 0; i < MAX_HABITS + 10; i++) {
    now += 100;
    store.recordHabitHit('p1', `card_${i}`, { isFailure: i % 2 === 0, dimension: 'overworld', now });
  }
  const c = store.getCharacterSync('p1');
  assert.equal(Object.keys(c.habits).length, MAX_HABITS);
  const targetId = `card_${MAX_HABITS + 5}`;
  assert.ok(c.habits[targetId]);

  const res = store.forget({ profile: 'p1', id: targetId, scope: 'character' });
  assert.equal(res.forgotten, true);
  assert.equal(Object.hasOwn(store.getCharacterSync('p1').habits, targetId), false);
  // Tombstoned ID is not re-recorded
  assert.equal(store.recordHabitHit('p1', targetId, { isFailure: true, now: now + 1000 }), null);
});

test('DaemonCore delivers dimension advisory via decision_needed after waitForSpawn and fuses lessons in knowledge_search', async () => {
  const body = new FakeBodyAdapter({ dimension: 'overworld', pos: { x: 0, y: 64, z: 0 } });
  const core = new DaemonCore({ body, profiles: ['local'] });
  await core.call('connect', { profile: 'local' });

  // Verify knowledge_search fuses character lessons ahead of static cards and filters forgottenIds
  await core.call('memory', {
    action: 'remember',
    scope: 'character',
    id: 'lesson_diamond_branch',
    kind: 'lesson',
    text: '钻石鱼骨矿道优先留备用铁镐',
    tags: ['diamond', '钻石'],
  });
  await core.call('memory', { action: 'forget', scope: 'character', id: 'mining_y_distribution_1201' });
  const search = await core.call('memory', { action: 'knowledge_search', query: '钻石', limit: 5 });
  assert.equal(search.results[0].id, 'lesson_diamond_branch');
  assert.equal(search.results[0].source, 'character_lesson');
  assert.ok(!search.results.some((r) => r.id === 'mining_y_distribution_1201'));

  // Trigger dimension transition to the_nether without gold armor
  const beforeSeq = core.events.rows.at(-1)?.event?.seq ?? 0;
  body.worldDimension = 'the_nether';
  body.emit('lifecycle', { epoch: core.epoch, type: 'dimension', dimension: 'the_nether' });
  await new Promise((r) => setTimeout(r, 30));

  const dimEvents = core.events.rows.filter((r) => r.event.seq > beforeSeq).map((r) => r.event);
  const decision = dimEvents.find((e) => e.type === 'decision_needed' && e.trigger === 'dimension');
  assert.ok(decision, 'Expected decision_needed(trigger:dimension) after entering the_nether without gold armor');
  assert.ok(Array.isArray(decision.advisories) && decision.advisories.some((a) => a.id === 'nether_portal_survival'));
  assert.ok(Buffer.byteLength(JSON.stringify(decision.advisories), 'utf8') <= DEFAULT_ADVISORY_MAX_BYTES);

  // Habit recorded for nether_portal_survival
  const charMem = core.memoryStore.getCharacterSync('local');
  assert.ok(charMem.habits.nether_portal_survival?.shown >= 1);

  await core.close();
});

test('gather execution track eats up to regenMinFood (18) when injured and safe', async () => {
  let eaten = false;
  const snap = {
    dimension: 'overworld',
    pos: { x: 0.5, y: 64, z: 0.5 },
    health: 14,
    food: 15,
    emptySlots: 20,
    inventory: [
      { name: 'stone_pickaxe', count: 1, slot: 36 },
      { name: 'cooked_beef', count: 3, slot: 37 },
    ],
    equipment: { hand: 'stone_pickaxe' },
  };
  const mc = {
    observe: async () => snap,
    find: async () => ({ status: 'ok', effects: 'confirmed', matches: [] }),
    move: async () => ({ status: 'ok', effects: 'confirmed', reached: true }),
    dig: async () => ({ status: 'ok', effects: 'confirmed' }),
    equip: async () => ({ status: 'ok', effects: 'confirmed' }),
    use: async () => {
      eaten = true;
      snap.food = 20;
      return { status: 'ok', effects: 'confirmed', confirmed: true };
    },
  };
  let receivedMinFood = null;
  const baseHelpers = createHelpers(mc, {});
  const helpers = {
    ...baseHelpers,
    eatIfNeeded: async (_s, opts) => {
      receivedMinFood = opts?.minFood;
      eaten = true;
      snap.food = 20;
      return { ate: true, status: 'ok', effects: 'confirmed' };
    },
  };
  const budget = {
    remainingWrite: () => 100,
    remainingRead: () => 500,
    remainingWallMs: () => 60_000,
    nearLimit: () => false,
  };
  await PLAYBOOK_MODULES.gather.run(
    { block: 'coal_ore', count: 1, maxRadius: 8 },
    {
      mc,
      helpers,
      budget,
      tactical: { hazards: { feetHazard: null } },
      checkpoint: (d) => d,
      emit: async () => null,
      log: () => {},
      runtimeCtx: { policy: { regenMinFood: 18 } },
    }
  );
  assert.equal(eaten, true);
  assert.equal(receivedMinFood, 18);
});
