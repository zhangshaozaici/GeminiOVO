import test from 'node:test';
import assert from 'node:assert/strict';
import {
  KNOWLEDGE_CATEGORIES,
  SURVIVAL_KNOWLEDGE_CARDS,
  getSurvivalKnowledgeCard,
  searchSurvivalKnowledge,
} from '../../dist/contracts/index.js';

test('seed knowledge bundles exactly 20 vanilla MC 1.20.1 cards across 5 categories', () => {
  assert.equal(SURVIVAL_KNOWLEDGE_CARDS.length, 20);
  const counts = Object.fromEntries(KNOWLEDGE_CATEGORIES.map((c) => [c, 0]));
  const ids = new Set();
  for (const card of SURVIVAL_KNOWLEDGE_CARDS) {
    assert.ok(!ids.has(card.id), `duplicate card id: ${card.id}`);
    ids.add(card.id);
    assert.ok(Object.hasOwn(counts, card.category), `unexpected category: ${card.category}`);
    counts[card.category]++;
    assert.ok(card.title.length > 0 && card.summary.length > 0);
    assert.ok(Array.isArray(card.tips) && card.tips.length >= 2);
  }
  assert.deepEqual(counts, {
    starter: 5,
    mining: 4,
    combat: 3,
    farming_magic: 3,
    late_game: 5,
  });
});

test('searchSurvivalKnowledge matches Chinese and English queries without cwd dependencies', () => {
  const diamondZh = searchSurvivalKnowledge({ query: '钻石 矿层 Y层', limit: 3 });
  assert.equal(diamondZh.total_cards, 20);
  assert.ok(diamondZh.results.length >= 1);
  assert.equal(diamondZh.results[0].id, 'mining_y_distribution_1201');

  const wardenEn = searchSurvivalKnowledge({ query: 'warden wool sculk', limit: 3 });
  assert.equal(wardenEn.results[0].id, 'deep_dark_warden');

  const shield = searchSurvivalKnowledge({ query: '盾牌 苦力怕', category: 'combat', limit: 3 });
  assert.ok(shield.results.every((r) => r.category === 'combat'));
  assert.ok(shield.results.some((r) => r.id === 'combat_shield_crit' || r.id === 'combat_mobs_counters'));

  assert.equal(getSurvivalKnowledgeCard('end_dragon_fight')?.category, 'late_game');
  assert.equal(getSurvivalKnowledgeCard('nonexistent'), null);
});
