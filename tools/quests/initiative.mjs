import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

// Start after joining a fresh fixture with no party and no prior idle proposal.
export async function initiative({probe, consoleCmd, call, rpc, sleep, check}) {
  const id = suffix => suffix.padStart(16, '0');
  const logs = id('A100');
  const stone = id('A200');
  await probe('team');
  const initial = await probe('pins');
  assert.equal(initial.host.pins, JSON.stringify([logs]));
  assert.equal(initial.self.pins, JSON.stringify([stone]));
  let after = 0;
  async function idle(wait_s = 4) {
    const res = await call('get_events', {wait_mode: 'initiative', after, wait_s, compact: true});
    after = res.cursor;
    return res.events.findLast(e => e.type === 'idle_scene');
  }
  const origin = (await call('companion_status')).position;
  const material = 'minecraft:cobblestone';
  // At the second decision this drop will be in sight but beyond automatic pickup.
  consoleCmd('summon minecraft:item ' + [origin.x + 10.5, origin.y + 0.2, origin.z + 0.5].join(' ')
    + ' {Item:{id:"minecraft:cobblestone",Count:1b},PickupDelay:0s,Motion:[0.0d,0.0d,0.0d]}');
  const first = await idle();
  assert.ok(first?.scene_id);
  const options = first.quests?.candidates;
  check(options?.length >= 2 && options.length <= 4, 'bounded visible idle quest candidates');
  assert.ok(options.some(q => q.quest_id === logs));
  const choice = options.find(q => q.quest_id === stone);
  assert.equal(choice?.tracking.self, true);
  assert.equal(choice.tasks[0].remaining, 3);
  assert.ok(options.every(q => !q.rewards && !q.description && q.can_progress));
  assert.doesNotMatch(JSON.stringify(options), /A400|C100|Spoiler|Secret/);
  assert.deepEqual(await probe(), initial);
  assert.equal(await idle(1.3), undefined);
  const guide = await readFile(new URL('../../plugin/skills/play-minecraft/quests.md', import.meta.url), 'utf8');
  const examples = [...guide.matchAll(/```json\s*([\s\S]+?)\s*```/g)].map(match => JSON.parse(match[1]));
  const [move, gather] = examples;
  Object.assign(move, {scene_id: first.scene_id, quest_id: stone, after});
  move.steps[0].pos = {...origin, x: origin.x + 4};
  const reply = await rpc('tools/call', {name: 'plan_submit',
    arguments: {...move, request_id: 'quest-hidden', quest_id: id('A400')}});
  check((reply.structuredContent ?? JSON.parse(reply.content[0].text)).error_code === 'STALE_SCENE',
    'a guessed hidden quest cannot start a normal plan');
  const denied = await rpc('tools/call', {name: 'plan_submit',
    arguments: {...move, request_id: 'quest-no-budget', steps: [
      {id: 'dig', type: 'harvest_blocks', pos: origin, block_ids: [material], radius: 2, max_blocks: 1}]}});
  const refused = denied.structuredContent ?? JSON.parse(denied.content[0].text);
  check(refused.error_code === 'INVALID_PARAMS' && /break_budget/.test(refused.message)
    && !(await call('companion_status')).active_job_id, 'a tracked quest supplies no missing break budget');
  assert.deepEqual(await probe(), initial);
  assert.deepEqual((await call('companion_status')).position, origin);
  const approach = await call('plan_submit', move);
  assert.equal(approach.status, 'completed');
  assert.equal((await call('companion_status')).position.x, origin.x + 4);
  assert.deepEqual(await probe(), initial);
  const retry = await call('plan_submit', {...move, wait_s: 0});
  assert.ok(retry.deduplicated && retry.job_id === approach.job_id);
  after = approach.cursor;
  const next = await idle();
  assert.ok(next?.scene_id && first.scene_id !== next.scene_id);
  check(next.quests?.direction === stone && next.drops?.[material] === 1,
    'the next decision can continue the same direction at the actual supply');
  const pickup = await call('plan_submit', {...gather, scene_id: next.scene_id, quest_id: stone, after});
  assert.equal(pickup.status, 'completed');
  after = pickup.cursor;
  // FTB checks the inventory on its own clock, independently of the pickup receipt.
  const progress = snapshot => snapshot.self.chapters[id('A000')][stone];
  let taken = await probe();
  for (let i = 0; i < 60 && progress(taken)[id('A201')] === 0; i++) {
    await sleep(100);
    taken = await probe();
  }
  const task = progress(taken);
  assert.equal(task[id('A201')], 1);
  check(Object.values(taken.self.bag).includes('cobblestone*1') && !task.completed,
    'two separate decisions produce a real pickup but do not complete the quest');
  const details = (await call('observe', {scope: 'quests', kind: 'nodes', quest_id: stone, detail: 'full'}))
    .quests.nodes[0];
  assert.equal(details.completed, task.completed);
  assert.equal(details.tasks[0].progress, task[id('A201')]);
  assert.equal(taken.self.pins, initial.self.pins);
  assert.deepEqual(taken.host.bag, initial.host.bag);
  const followup = await idle();
  assert.equal(followup?.quests?.direction, stone);
  assert.equal(followup.quests.candidates[0].tasks[0].remaining, 3 - task[id('A201')]);
  const pause = await call('plan_submit', {request_id: 'quest-no-change', scene_id: followup.scene_id,
    quest_id: stone, after, wait_s: 6, budget: move.budget, steps: [{id: 'pause', type: 'wait', ticks: 3}]});
  assert.equal(pause.status, 'completed');
  after = pause.cursor;
  check(!await idle(1.4), 'a completed action without changed facts causes no new idle offer');
}
