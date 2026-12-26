import assert from 'node:assert/strict';
import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';

// Fresh save. The independent witness reads FTB's team data, bags and the two test cells.
export async function continuity({dir, probe, consoleCmd, call, rpc, sleep, close, launch, check}) {
  const id = s => s.padStart(16, '0');
  const node = (r, code) => r.self.chapters[id(code[0] + '000')][id(code)];
  const wait = (ticks = 180) => ({id: 'pause', type: 'wait', ticks});
  const walk = {id: 'walk', type: 'move_to', pos: {x: 22, y: -60, z: 0}, range: 0.6};
  const place = x => ({id: 'place' + x, type: 'place_block', pos: {x, y: -60, z: 2},
    item_id: 'minecraft:bricks', auto_equip: true, face: 'up'});
  const submit = args => call('plan_submit', args);
  const query = ({job_id}) => call('plan_query', {job_id});
  let after = 0;
  async function until(label, read, matches) {
    for (let n = 0; n < 80; n++) {
      const value = await read();
      if (matches(value)) return value;
      await sleep(60);
    }
    throw Error('Timed out waiting for ' + label);
  }
  async function proposal(code, request_id, steps = [wait()], inspect) {
    const quest_id = id(code);
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = await call('get_events', {wait_mode: 'initiative', after, wait_s: 2, compact: true});
      after = result.cursor;
      const scene = result.events.findLast(e => e.type === 'idle_scene');
      if (scene?.quests?.candidates?.some(q => q.quest_id === quest_id)) {
        inspect?.(scene.quests.candidates);
        return {scene_id: scene.scene_id, quest_id, request_id, steps};
      }
    }
    throw Error('Missing candidate ' + code + ' for ' + request_id);
  }
  async function stale(args) {
    const result = await rpc('tools/call', {name: 'plan_submit', arguments: args});
    assert.equal((result.structuredContent ?? JSON.parse(result.content[0].text)).error_code, 'STALE_SCENE');
    assert.ok(!(await call('companion_status')).active_job_id);
  }
  async function invalidated(job) {
    const end = await until('direction invalidation', () => query(job), r => r.status === 'invalidated');
    assert.equal(end.pause_reason, 'direction_changed');
    return end;
  }

  await sleep(800);
  const solo = await proposal('A100', 'before-team');
  assert.ok((await probe('team')).same);
  await stale(solo);
  const unlocked = await proposal('A100', 'before-lock');
  assert.ok((await probe('lock')).self.locked);
  await stale(unlocked);
  await probe('unlock');
  const original = await proposal('A100', 'before-reload');
  const file = path.join(dir, 'config', 'ftbquests', 'quests', 'chapters', 'start.snbt');
  await writeFile(file, (await readFile(file, 'utf8')).replace('Gather logs', 'Forest work'));
  consoleCmd('ftbquests reload');
  await probe();
  await stale(original);
  const prior = await proposal('A100', 'before-message');
  await probe('message');
  await stale(prior);
  const offered = await proposal('A100', 'before-completion', [wait()], candidates =>
    assert.ok(candidates.some(q => q.quest_id === id('B100') && !q.dependencies_met && q.can_progress)));
  consoleCmd('give TestHost minecraft:oak_log 2');
  const progressed = await until('shared completion', () => probe(), r => node(r, 'A100').completed);
  await stale(offered);
  assert.ok(node(progressed, 'B100').deps);
  await stale({...offered, request_id: 'before-dependency', quest_id: id('B100')});
  check(true, 'team, lock, definition, owner message, dependency and teammate completion reject stale proposals');

  consoleCmd('tp @a[name=!TestHost] 0.5 -60 0.5');
  await until('start position', () => probe('field'), p => Math.abs(p.x - 0.5) < 0.1);
  const route = await proposal('A200', 'partial', [walk]);
  const moving = await submit(route);
  await until('movement', () => probe('field'), p => p.x > 1 && p.x < 12);
  consoleCmd('give TestHost minecraft:cobblestone 1');
  const partial = await until('partial progress', () => probe('field'), p => node(p, 'A200')[id('A201')] === 1);
  assert.ok(!node(partial, 'A200').completed);
  await invalidated(moving);
  const halted = await probe('field');
  check(halted.x < 20, 'updated gap interrupts a moving companion before arrival');

  // Keep the unrelated change isolated from any inventory updates credited to the selected node.
  consoleCmd('clear TestHost minecraft:cobblestone');
  const cleared = await probe();
  assert.equal(node(cleared, 'A200')[id('A201')], 1);
  assert.ok(!Object.values(cleared.host.bag).some(item => item.startsWith('cobblestone*')));
  consoleCmd('tp @a[name=!TestHost] 0.5 -60 0.5');
  consoleCmd('give @a[name=!TestHost] minecraft:bricks 2');
  const bricks = p => Object.values(p.self.bag).find(stack => stack.startsWith('bricks*'));
  await until('two bricks', () => probe('field'), p => bricks(p) === 'bricks*2' && Math.abs(p.x - 0.5) < 0.1);
  await sleep(700); // Let teleport inertia and the inventory scan settle before requesting a scene.
  const work = await proposal('A200', 'invest', [{id: 'prep', type: 'wait', ticks: 25}, place(1), wait(), place(2)]);
  work.budget = {place_budget: 2, break_budget: 0, max_steps: 4, max_ticks: 400};
  const accepted = await submit(work);
  consoleCmd('give TestHost minecraft:apple 1');
  const other = await until('unrelated chapter progress', () => probe(), p => node(p, 'B200').completed);
  assert.equal(node(other, 'A200')[id('A201')], 1);
  await probe('block');
  const first = await until('first placement or interruption', () => query(accepted),
    r => r.remaining_place_budget === 1 || !['queued', 'running', 'waiting'].includes(r.status));
  assert.equal(first.remaining_place_budget, 1, 'unrelated chapter or reward restrictions interrupted the route: ' + first.status);
  await probe('allow');
  consoleCmd('give TestHost minecraft:cobblestone 3');
  await until('team completion', () => probe(), p => node(p, 'A200').completed);
  const settled = await invalidated(accepted);
  assert.equal(settled.remaining_place_budget, 1);
  assert.equal(settled.receipt.operations.filter(op => op.kind === 'place_block' && op.effects === 'confirmed').length, 1);
  const duplicate = await submit(work);
  assert.ok(duplicate.deduplicated && duplicate.job_id === accepted.job_id && duplicate.status === 'invalidated');
  const field = await probe('field');
  assert.equal(bricks(field), 'bricks*1');
  assert.equal(field.tile1, 'Block{minecraft:bricks}');
  assert.equal(field.tile2, 'Block{minecraft:air}');
  check(true, 'one placement and one charge survive teammate completion and request replay', {placed: 1, remaining: 1});

  const preparing = await submit(await proposal('B100', 'owner-message', [wait(), place(2)]));
  await until('preparation', () => query(preparing), r => r.status === 'waiting');
  await probe('message');
  await invalidated(preparing);
  const originalRoute = await submit(await proposal('B100', 'preempted', [walk]));
  await until('active route', () => probe('field'), p => p.x > 1 && p.x < 12);
  const override = await submit({request_id: 'urgent', priority: 'urgent', steps: [wait(30)]});
  assert.equal((await query(originalRoute)).status, 'queued');
  await probe('lock');
  await probe('unlock');
  await until('unrelated instruction', () => query(override), r => r.status === 'completed');
  await invalidated(originalRoute);
  check((await probe('field')).x < 20, 'owner messages and priority commands retire only the selected route');

  const paused = await proposal('B100', 'suspended');
  const suspended = await submit(paused);
  await until('waiting', () => query(suspended), r => r.status === 'waiting');
  const current = await submit({request_id: 'current', priority: 'preempt', steps: [wait()]});
  const queued = await submit({request_id: 'queued', steps: [wait()]});
  assert.equal((await query(suspended)).status, 'queued');
  assert.equal((await query(queued)).status, 'queued');
  await call('stop');
  const fresh = await submit({request_id: 'fresh', steps: [wait(2)]});
  for (const job of [suspended, current, queued]) assert.equal((await query(job)).status, 'stopped');
  const replay = await submit(paused);
  assert.ok(replay.deduplicated && replay.status === 'stopped' && replay.job_id === suspended.job_id);
  await until('new request', () => query(fresh), r => r.status === 'completed');
  check(true, 'stop clears current, suspended and queued jobs and permits a fresh request');

  const old = await proposal('B100', 'before-restart');
  const pending = await submit(old);
  await until('unfinished work', () => query(pending), r => r.status === 'waiting');
  await close();
  await launch();
  await stale({...old, request_id: 'after-restart'});
  const again = await probe('field');
  const observed = await call('observe', {scope: 'quests', kind: 'nodes', quest_id: id('A200')});
  assert.ok(node(again, 'A200').completed && observed.quests.nodes[0].completed);
  assert.equal(again.tile2, 'Block{minecraft:air}');
  check(!(await call('companion_status')).active_job_id, 'rejoin reads saved progress without resuming work or reusing a scene');
}
