import assert from 'node:assert/strict';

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
  const budget = {max_steps: 2, max_ticks: 200, break_budget: 0, place_budget: 0};
  const origin = (await call('companion_status')).position;
  const move = {request_id: 'quest-approach', scene_id: first.scene_id, quest_id: stone, after, wait_s: 12,
    budget, steps: [{id: 'go', type: 'move_to', pos: {...origin, x: origin.x + 4}, range: 0.6}]};
  const reply = await rpc('tools/call', {name: 'plan_submit',
    arguments: {...move, request_id: 'quest-hidden', quest_id: id('A400')}});
  check((reply.structuredContent ?? JSON.parse(reply.content[0].text)).error_code === 'STALE_SCENE',
    'a guessed hidden quest cannot start a normal plan');
  assert.deepEqual((await call('companion_status')).position, origin);
}
