import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { CONNECTION_STATES as C, EFFECT_CERTAINTY as FX, ERROR_CODES as E, LIMITS } from '../../dist/contracts/index.js';
import { DaemonCore, EventLog, MemoryStore, isAttentionEvent } from '../../dist/daemon/index.js';
import {
  DEFAULT_MOMENT_COOLDOWN_MS,
  OwnerChatController,
  URGENT_MOMENT_COOLDOWN_MS,
  WORLD_MOMENT_TTL_MS,
  classifyOwnerOrder,
  isOwnerDirectiveOrCorrection,
} from '../../dist/daemon/owner-chat.js';
import { CommandPolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { ScriptRunner } from '../../dist/runner/script-runner.js';

const pos = (x, y = 64, z = 0) => ({ x, y, z });
const flush = () => new Promise(setImmediate);

function makeTempDir(t, prefix = 'gemini-ovo-chat-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function companion(t, options = {}) {
  let now = 100_000;
  const body = options.body ?? new FakeBodyAdapter({ position: pos(0) });
  if (!options.body) body.entities = [{ id: 5, type: 'player', name: 'Alex', username: 'Alex', pos: pos(2) }];
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'], ...(options.friends ? { friends: options.friends } : {}) }),
    commandPolicy: new CommandPolicy({ clock: () => now }),
    tracePath: null,
    ...options,
  });
  core.ownerChat.clock = () => now;
  core.events.clock = () => now;
  t.after(() => core.close());
  if (options.autoConnect !== false) await core.call('connect', { profile: 'local' });
  return {
    core,
    body,
    now: () => now,
    tick: (ms = DEFAULT_MOMENT_COOLDOWN_MS) => { now += ms; },
    environment: (evt) => body.emit('environment', { epoch: core.epoch, ...evt }),
    moments: () => core.events.rows.filter((r) => r.event.type === 'world_moment').map((r) => r.event),
  };
}

test('intent-classifier separates directives, avoidance/tactical corrections, explicit stops, and passive chatter', () => {
  for (const line of [
    '别挖了，先回家', '先快速去捡掉落物', '改去挖钻石', '先别弄这批，去整理一下箱子', 'please pick up the drops',
    '避开水坑', '先绕开那片岩浆', '绕过前面那个洞', '躲开点苦力怕', '远离熔岩',
    '遇到僵尸跑什么，怎么不直接打？', '碰到骷髅怎么不直接打', '见到蜘蛛直接打别跑', '遇到僵尸直接打',
  ]) {
    assert.deepEqual([classifyOwnerOrder(line), isOwnerDirectiveOrCorrection(line)], ['directive', true], line);
  }
  for (const line of ['停手', '先停一下过来', '别挖了', '别挖了，先回家，停手']) {
    assert.deepEqual([classifyOwnerOrder(line), isOwnerDirectiveOrCorrection(line)], ['stop', false], line);
  }
  for (const line of [
    '', '快点啊', '怎么又在绕圈圈', '什么情况', '怎么老是卡这个预算',
    '你好', '找到没', '回来了吗', 'go home?', '你在吗', '挖到铁矿了吗', '身上有工具吗', '包里有什么',
    '吃饱了', '挖得真快！', '打得好！', '回来了！', '过来了', '出发啦', '修好了', '找不到', '打不过',
  ]) {
    assert.equal(classifyOwnerOrder(line), null, line);
  }
});

test('all owner queries defer to brain with zero local template chat while keeping turn micro-expression', async (t) => {
  const { core, body } = await companion(t);
  const beforeSeq = core.events.seq;

  for (const text of [
    '在吗？', '你在哪？', '你在干啥？', '血量多少？', '身上穿什么装备',
    '包里有多少钻石', '箱子里还有多少铁？', '快点挖啊', '今天天气不错',
  ]) {
    body.playerChat('Alex', text);
  }
  await flush();

  // Zero local template replies are ever sent to Minecraft chat.
  assert.deepEqual(body.chatLines, []);
  const page = await core.call('get_events', { after: beforeSeq, wait_s: 0, wait_mode: 'attention' });
  const queries = page.events.filter((e) => e.type === 'query');
  assert.equal(queries.length, 9);
  for (const q of queries) {
    assert.equal(q.local_acked, false);
    assert.equal(q.local_answered, false);
    assert.equal(q.local_ack_text, undefined);
  }
  assert.equal(core.metricsSnapshot().smoothness.companion_chat.owner_queries, 9);
  assert.equal(core.metricsSnapshot().smoothness.companion_chat.tier1_factual, 0);
  // Idle owner chat still triggers subtle turn micro-expression toward the owner.
  assert.ok(body.expressions.some((e) => e.kind === 'turn' && e.entityId === 5));

  // EventLog backward compatibility for legacy local_answer_pending helpers.
  const evLog = new EventLog({ capacity: 50 });
  const ev = evLog.append('query', { username: 'Owner', text: 'where?', role: 'owner', local_acked: true, local_answer_pending: true });
  assert.equal(evLog.clearPendingLocalAnswers(), 1);
  const firstRead = evLog.read(0, 50, { attentionFilter: isAttentionEvent });
  assert.equal(firstRead.events[0].seq, ev.seq);
  assert.equal(evLog.clearQueryLocalAcked(ev.seq), false);
  assert.equal(evLog.read(firstRead.next_cursor, 50, { attentionFilter: isAttentionEvent }).events.length, 0);
});

test('owner vs guest isolation, say sanitization/idempotency/rate-limit, and mc.say cap', async (t) => {
  const spawn = Promise.withResolvers(), body = new FakeBodyAdapter({ position: pos(12, 64, -8) });
  body.waitForSpawn = () => spawn.promise;
  const { core, tick } = await companion(t, { body, autoConnect: false });

  const connP = core.call('connect', { profile: 'local' });
  await Promise.resolve(); await Promise.resolve();
  await assert.rejects(core.call('say', { text: 'hey', request_id: 'r1' }), { code: E.NOT_CONNECTED });
  spawn.resolve(); await connP;

  // Guest isolation: guests emit chat (not query), never trigger StopLatch, and never trigger local template chat.
  body.playerChat('Guest', '你在哪？');
  body.playerChat('Guest', '停手');
  assert.deepEqual([core.events.rows.at(-1).event.type, core.stopLatch.halted, body.chatLines.length], ['chat', false, 0]);
  assert.equal(core.events.rows.at(-1).event.attention, true);
  assert.equal(core.events.rows.at(-1).event.social_decision, 'decline_stranger');

  await Promise.all([1, 2].map(() => core.call('say', { text: 'hey', request_id: 'r1' })));
  await assert.rejects(core.call('say', { text: 'changed', request_id: 'r1' }), { code: E.REQUEST_CONFLICT });
  for (const bad of ['/give', 'hi\n', 'hi\r', 'hi\t', '\x1b[31mhi', '\u00a7cred']) {
    await assert.rejects(core.call('say', { text: bad, request_id: 'bad-' + bad }), { code: E.POLICY_DENIED });
  }
  await assert.rejects(core.call('say', { text: 'too fast', request_id: 'fast' }), { code: E.LIMIT_EXCEEDED });

  tick(LIMITS.SAY_MIN_INTERVAL_MS);
  const origChat = body.chat.bind(body);
  let failOnce = true;
  body.chat = (line) => (failOnce ? Promise.reject(new Error('chat drop')) : origChat(line));
  await assert.rejects(core.call('say', { text: 'retry me', request_id: 'say-retry' }), /chat drop/);
  failOnce = false; tick(LIMITS.SAY_MIN_INTERVAL_MS);
  assert.deepEqual(await core.call('say', { text: 'retry me', request_id: 'say-retry' }), { sent: true });

  // In-script mc.say 600ms rate_limited + SCRIPT_MAX_SAY_CALLS (5) cap.
  const rateBody = new FakeBodyAdapter();
  const { core: rateCore } = await companion(t, { body: rateBody });
  const rateRes = await rateCore.call('run_script', {
    request_id: 'mc-say-rate',
    code: 'return [await mc.say({ text: "first" }), await mc.say({ text: "too fast" })];',
  });
  assert.deepEqual([rateRes.returned[0].sent, rateRes.returned[1].reason], [true, 'rate_limited']);

  let bNow = 10_000;
  const budgetCore = new DaemonCore({ body: new FakeBodyAdapter(), commandPolicy: new CommandPolicy({ clock: () => (bNow += 1000) }), tracePath: null });
  t.after(() => budgetCore.close());
  await budgetCore.call('connect', { profile: 'local' });
  const sayBudget = await budgetCore.call('run_script', {
    request_id: 'mc-say-cap', code: 'const o=[]; for (let i=0;i<7;i++) o.push(await mc.say({text:"step "+i})); return o;',
  });
  assert.equal(sayBudget.returned.slice(0, 5).every((r) => r.sent === true), true);
  assert.deepEqual([sayBudget.returned[5].reason, sayBudget.returned[6].reason], ['say_limit', 'say_limit']);
});

test('owner_query_yield, owner_hold, backlog deferral, non-directive persistence, and StopLatch 2-axis fence', async (t) => {
  // 1. Passive feedback, guest orders, and factual questions keep active work running without interruption.
  {
    const entered = Promise.withResolvers(), finish = Promise.withResolvers();
    const { core, body } = await companion(t, { ambientChat: false });
    t.after(() => finish.resolve());
    const origExec = body.execute.bind(body);
    body.execute = async (cap, args, ctx) => cap === 'mc.wait' ? (entered.resolve(ctx), await finish.promise, ctx.guard(), {}) : origExec(cap, args, ctx);
    const yieldSpy = t.mock.method(core, '_requestOwnerSoftYield');
    const work = core.call('run_script', { request_id: 'persist', code: 'await mc.wait({durationMs:80}); return 42;' });
    const ctx = await entered.promise, job = core.active, stopGen = core.stopLatch.stopGeneration;

    for (const line of ['快点啊', '怎么又在绕圈圈', '什么情况', '箱子里还有多少铁？', '为什么要放箱子？', '血量多少？', '在吗']) {
      body.playerChat('Alex', line);
    }
    body.playerChat('Guest', '停手'); body.playerChat('Guest', '改去挖钻石');
    await flush();

    assert.deepEqual([yieldSpy.mock.callCount(), core.active === job, ctx.signal.aborted, core.stopLatch.halted, core.stopLatch.stopGeneration], [0, true, false, false, stopGen]);
    assert.equal(body.chatLines.length, 0);
    assert.ok(core.metricsSnapshot().smoothness.companion_chat.non_directive_no_interruptions >= 7);
    const early = await work;
    assert.equal(early.state, 'running');
    assert.equal(early.owner_query_pending, undefined);
    assert.ok(Array.isArray(early.pending_queries) && early.pending_queries.length >= 1);
    assert.ok(early.pending_queries.every((q) => q.owner_intent === 'chat' || q.owner_intent === 'social'));
    finish.resolve();
    assert.equal((await job.done).returned, 42);
  }

  // 2. Owner directive before submission defers cleanly (state:'deferred') and starts once processed_after acknowledges it.
  {
    let starts = 0, task = Promise.withResolvers();
    const { core, body } = await companion(t, {
      ambientChat: false,
      runner: { start: () => ({ done: (starts++, task.promise), stop: () => { task.resolve({ state: 'stopped', effects: 'confirmed' }); return task.promise; } }) },
    });
    t.after(() => task.resolve({ state: 'ok', effects: 'confirmed' }));
    body.playerChat('Alex', '去帮我挖点铁矿');
    const qSeq = core.events.seq;
    const deferred = await core.call('run_script', { code: 'dig', request_id: 'defer-1' });
    assert.deepEqual([deferred.state, deferred.reason, deferred.owner_query_pending, starts], ['deferred', 'owner_query_pending', qSeq, 0]);
    const started = core.call('run_script', { code: 'dig', request_id: 'defer-1', processed_after: qSeq });
    await flush(); assert.equal(starts, 1);
    task.resolve({ state: 'ok', effects: 'confirmed' });
    assert.equal((await started).state, 'ok');
  }

  // 3. Real ScriptRunner directive soft-yield drains confirmed 763 write & preserves genuine lost packet as unknown without latching stop.
  for (const [mode, receipt, expectedEffects] of [
    ['confirmed', { status: 'ok', dispatch: 'sent', confirmed: true, effects: 'confirmed' }, 'confirmed'],
    ['unknown', { status: 'unconfirmed', dispatch: 'sent', confirmed: false, effects: 'unknown', reason: 'confirm_timeout' }, 'unknown'],
  ]) {
    const body = new FakeBodyAdapter();
    const core = new DaemonCore({ body, runner: new ScriptRunner({ overrideDir: null }), owners: new OwnerRegistry({ owners: ['Alex'] }), syncWaitMs: 500, tracePath: null, ambientChat: false });
    t.after(() => core.close());
    await core.call('connect', { profile: 'local' });
    const entered = Promise.withResolvers(), settle = Promise.withResolvers();
    let writes = 0;
    body.execute = async (id) => id === 'mc.use' ? (writes++, entered.resolve(), settle.promise) : { status: 'ok', effects: 'confirmed' };
    const jobP = core.call('run_script', { request_id: `yield-${mode}`, code: 'await mc.use({via:"block",held:"stone_hoe",aim:{pos:{x:1,y:63,z:0}}}); await mc.use({via:"block",held:"stone_hoe",aim:{pos:{x:2,y:63,z:0}}});' });
    await entered.promise;
    body.playerChat('Alex', '别挖了，先回家');
    await new Promise((r) => setTimeout(r, 15));
    settle.resolve(receipt);
    const res = await jobP;
    const term = res.final_event_seq ? res : await core.jobs.get(res.job_id).done;
    assert.deepEqual([writes, term.state, term.reason, term.effects, core.stopLatch.halted], [1, 'stopped', 'owner_query_yield', expectedEffects, false], mode);
  }

  // 4. Pipeline owner_hold verifies live expect & refuses resume past unknown effects.
  {
    const { core, body } = await companion(t, { ambientChat: false }), p = pos(1, 64, 0);
    body.execute = () => { core._requestOwnerSoftYield(core.active); body.setBlock(p, 'stone'); return { dispatch: 'sent', effects: 'confirmed' }; };
    const r = await core.call('run_script', { request_id: 'hold-ok', pipeline: { op: 'start', silent: true, steps: [{ id: 'work', code: 'await mc.use({via:"held"});', expect: { block: 'stone', pos: p } }] } });
    assert.deepEqual([r.plan_state, r.blocker.requires_revision], ['owner_hold', false]);
    assert.deepEqual((await core.call('status', { plan_id: r.plan_id })).confirmed_outputs, { work: { effects: 'confirmed', anchor: p } });

    const { core: uCore, body: uBody } = await companion(t, {
      ambientChat: false, body: new FakeBodyAdapter({ inventory: { dirt: 1 } }),
      runner: { start({ dispatch }) { const done = dispatch('mc.dig', { pos: p }).then((x) => ({ state: 'stopped', effects: x.effects })); return { done, softYield: () => done, stop: () => done }; } },
    });
    uBody.execute = () => { uCore._requestOwnerSoftYield(uCore.active); return { dispatch: 'inDoubt', effects: 'unknown' }; };
    const ur = await uCore.call('run_script', { request_id: 'hold-unk', pipeline: { op: 'start', silent: true, steps: [{ id: 'gather', playbook: 'gather', params: { item: 'dirt', net_gain: 1 } }] } });
    assert.deepEqual([ur.plan_state, ur.blocker.requires_revision], ['needs_attention', true]);
    await assert.rejects(uCore.call('run_script', { request_id: 'hold-res', pipeline: { op: 'resume', plan_id: ur.plan_id, expected_rev: ur.plan_rev } }), { code: E.BAD_ARGUMENT });
  }

  // 5. StopLatch 2-axis fence: targeted stop(job_id) doesn't latch; owner stop survives lifecycle/reconnect/stop() until processed_after ack; negations ignored.
  {
    let task;
    const { core, body } = await companion(t, {
      syncWaitMs: 5,
      runner: { start: () => { task = Promise.withResolvers(); return { done: task.promise, stop: () => { task.resolve({ state: 'stopped', effects: 'confirmed' }); return task.promise; } }; } },
    });
    t.after(() => task?.resolve({ state: 'ok', effects: 'confirmed' }));
    const j1 = await core.call('run_script', { code: 'job1', request_id: 'tstop-1' });
    await core.call('stop', { job_id: j1.job_id }); await core.jobs.get(j1.job_id).done;
    assert.equal(core.stopLatch.halted, false);

    const j2 = await core.call('run_script', { code: 'job2', request_id: 'ohalt-1' });
    body.playerChat('Alex', '先停一下过来');
    const haltSeq = core.stopLatch.haltQuerySeq;
    assert.deepEqual([core.stopLatch.halted, core.stopLatch.haltOrigin, body.chatLines.length], [true, 'owner_chat', 0]);
    await core.jobs.get(j2.job_id).done;

    body.emit('lifecycle', { epoch: core.epoch, type: 'dimension', dimension: 'the_nether' });
    body.emit('lifecycle', { epoch: core.epoch, type: 'death' });
    await flush();
    await core.call('disconnect'); await core.call('connect', { profile: 'local' }); await core.call('stop');
    assert.deepEqual([core.stopLatch.haltOrigin, core.stopLatch.haltQuerySeq], ['owner_chat', haltSeq]);

    await assert.rejects(core.call('run_script', { code: 'stale', request_id: 'stale-1' }, { deliveredQuerySeqs: [haltSeq] }), (err) => err?.code === E.INTERRUPTED && err?.details?.reason === 'owner_halt_unacknowledged');
    const resumed = core.call('run_script', { code: 'ok', request_id: 'ack-1', processed_after: haltSeq });
    await flush(); task.resolve({ state: 'ok', effects: 'confirmed' });
    assert.deepEqual([(await resumed).state, core.stopLatch.halted], ['ok', false]);

    for (const safe of ['别停', '先别停手', '停雨了', '怎么停了？', "don't stop"]) {
      body.playerChat('Alex', safe); assert.equal(core.stopLatch.halted, false, safe);
    }
    const directStop = core.events.append('query', { name: 'Alex', text: '别挖了停手', local_acked: false });
    const sp = await core.call('run_script', { code: 'no', request_id: 'direct-stop', processed_after: directStop.seq - 1 });
    assert.deepEqual([sp.state, sp.reason, core.stopLatch.halted], ['stopped', 'owner_stop_pending', true]);
  }
});

test('post-combat, vital escape, and verified gift/pickup emit structured world_moment cues with zero local chat', async (t) => {
  const { core, body, tick, moments } = await companion(t);
  let result = { target: 'zombie', killed: true, killCredit: 'self', status: 'ok', effects: 'confirmed' };
  body.execute = async () => result;
  const fight = (targetId, silent = false) => core.runReflex({
    id: 'mc.attack', args: { target: 'zombie' }, tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration, targetId, silent,
  });

  await fight(1); await flush();
  assert.deepEqual(body.chatLines, []);
  const m1 = moments().at(-1);
  assert.equal(m1.kind, 'combat_kill');
  assert.equal(m1.subject, 'zombie');
  assert.equal(m1.kill_credit, 'self');

  // Same episode deduped.
  tick(); await fight(1); await flush();
  assert.equal(moments().length, 1);

  // Kill by other preserves kill_credit: 'other' (supersedes previous unread combat_kill).
  result = { ...result, killCredit: 'unknown' };
  await fight(2); await flush();
  const m2 = moments().at(-1);
  assert.equal(m2.kind, 'combat_kill');
  assert.equal(m2.kill_credit, 'other');

  // Silent and unknown-effect fights never emit moments.
  const seqBefore = m2.seq;
  tick(); await fight(3, true); await flush();
  result = { ...result, effects: 'unknown' }; await fight(4); await flush();
  assert.equal(moments().at(-1).seq, seqBefore);

  // Vital escape emits high-significance escape moment.
  tick();
  result = { status: 'ok', effects: 'confirmed', vitalOutcome: 'escaped' };
  await core.runReflex({ id: 'mc.move', args: { to: pos(1), route: 'safe' }, hazard: 'drowning', safeOnly: true, epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration, tier: AUTONOMY_TIERS.VITAL_ESCAPE });
  await flush();
  const esc = moments().find((m) => m.kind === 'escape');
  assert.equal(esc.subject, 'drowning');
  assert.equal(esc.significance, 6);
  assert.deepEqual(body.chatLines, []);

  // Verified gift vs pickup: bound offer + self-collect + slot gain -> gift; mismatch -> pickup.
  const { core: gCore, body: gBody, tick: gTick, moments: gMoments } = await companion(t);
  const pkt = (type, fields) => gBody.emit('drop', { type, epoch: gCore.epoch, ...fields });
  const spawn = (id, item, count = 1) => pkt('spawn', { drop: { id, item, count, pos: pos(2), spawnSeq: id } });
  const collect = (id, item, self = true, count = 1) => pkt('collect', { entityId: id, self, item, count, inventorySeq: gBody.invSeq });
  const gain = (item, count = 1) => { gBody.inventory[item] = (gBody.inventory[item] ?? 0) + count; gBody.emit('serverInventory', { epoch: gCore.epoch, seq: ++gBody.invSeq }); };

  gBody.playerChat('Alex', '给你丢了2个钻石。');
  gTick(650); spawn(10, 'diamond', 2); collect(10, 'diamond', true, 2); await flush();
  assert.equal(gMoments().length, 0);
  gain('diamond', 2); await flush();
  assert.equal(gMoments().at(-1).kind, 'gift');
  assert.equal(gMoments().at(-1).subject, 'diamond');
  assert.equal(gMoments().at(-1).count, 2);

  gTick(); gBody.playerChat('Steve', '给你丢了1个绿宝石。');
  spawn(11, 'emerald'); gain('emerald'); collect(11, 'emerald'); await flush();
  assert.equal(gMoments().at(-1).kind, 'pickup');
  assert.equal(gMoments().at(-1).subject, 'emerald');

  gTick(); gBody.playerChat('Alex', '给你丢了1个盾牌。');
  gTick(650); spawn(13, 'shield'); collect(13, 'shield', true, 2); gain('shield', 2); await flush();
  assert.equal(gMoments().at(-1).kind, 'pickup');
  assert.equal(gMoments().at(-1).subject, 'shield');
  assert.deepEqual(gBody.chatLines, []);
});

test('tactical sightings, biome/weather/dayPhase/owner_near, priority coalescing, and ambientChat opt-out', async (t) => {
  const { core, body, tick, environment, moments } = await companion(t);
  const ore = pos(3, 65), cover = pos(1, 65);
  body.setBlock(ore, 'diamond_ore'); body.setBlock(cover, 'stone');

  const find = async (id, kind, name) => {
    const args = { kind, name, radius: 8 };
    const rec = await core.call('run_script', { request_id: id, code: `return await mc.find(${JSON.stringify(args)});` });
    core.ownerChat.handleObservation('mc.find', args, rec.returned); await flush();
  };
  await find('covered', 'blocks', 'diamond_ore');
  assert.equal(moments().length, 0);
  body.setBlock(cover, 'air'); environment({ type: 'biome', biome: 'plains', pos: pos(0) });
  await find('seen', 'blocks', 'diamond_ore');
  assert.equal(moments().at(-1).kind, 'sighting');
  assert.equal(moments().at(-1).subject, 'diamond_ore');
  assert.deepEqual(body.chatLines, []);

  // Same vein deduped; non-rare blocks/passive mobs ignored; notable biome transition emits biome moment.
  const firstOreSeq = moments().at(-1).seq;
  tick(); await find('same-vein', 'blocks', 'diamond_ore');
  body.entities.push({ id: 40, name: 'cow', type: 'animal', category: 'passive', pos: pos(3, 64, 2), height: 1.4 });
  await find('cow', 'entities', 'cow');
  for (let i = 0; i < 10; i++) { core.ownerChat.handleObservation('mc.find', { kind: 'blocks' }, [{ block: 'stone', pos: pos(3, 65, 1) }]); await flush(); }
  assert.equal(moments().at(-1).seq, firstOreSeq);
  tick(); environment({ type: 'biome', biome: 'cherry_grove', pos: pos(20) }); await flush();
  assert.equal(moments().at(-1).kind, 'biome');
  assert.equal(moments().at(-1).subject, 'cherry_grove');

  // Tactical transitions: visible-only, never emit during reflex lease, silent respected.
  const tr = (p, n) => core.ownerChat.handleTacticalTransition(p, n);
  const debris = (state) => ({ targets: [{ block: 'ancient_debris', pos: pos(9, 65), state }] });
  const creeper = (id, state = 'visible', fusing = true) => ({ threats: { visibleFusingCreeper: { id, state, fusing } } });
  const seqBeforeTr = core.events.seq;
  tr(null, debris('indexed')); tr(debris('indexed'), debris('exposed')); tr(creeper(20, 'occluded'), creeper(20, 'visible', false)); await flush();
  const lease = core.arbiter.acquire('reflex', core.epoch, AUTONOMY_TIERS.VITAL_ESCAPE, { action: 'mc.move' });
  tr(creeper(20, 'visible', false), creeper(20)); await flush();
  core.arbiter.release(lease); tr(creeper(20), creeper(20)); await flush();
  assert.equal(moments().filter((m) => m.seq > seqBeforeTr).length, 0);

  tick(); tr(creeper(20), creeper(21)); await flush();
  assert.equal(moments().at(-1).subject, 'creeper');
  assert.equal(moments().at(-1).significance, 7);

  tick(); tr(null, { ...debris('visible'), silent: true }); await flush();
  assert.equal(moments().at(-1).subject, 'creeper');
  tr(null, { targets: [{ block: 'ancient_debris', pos: pos(25, 65), state: 'visible' }] }); await flush();
  assert.equal(moments().at(-1).subject, 'ancient_debris');

  // Hook exception logs warning without breaking RPC.
  const { core: fCore, body: fBody } = await companion(t);
  const hookErr = new Error('tactical boom');
  fCore.ownerChat.handleTacticalTransition = () => { throw hookErr; };
  let rev = 1; fBody.tacticalFrame = () => ({ epoch: fCore.epoch, dimension: fBody.dimension(), rev }); fBody.execute = () => { rev++; return { health: 20 }; };
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal((await fCore.call('run_script', { request_id: 'hook-warn', code: 'return mc.observe({what:"state"});' })).state, 'ok');
  assert.deepEqual(warn.mock.calls.map((c) => c.arguments), [['Owner chat tactical transition failed:', hookErr]]);

  // Priority coalescing (combat > weather), owner query clears pending candidate, dusk/night single episode, owner_near wave, ambientChat: false opt-out.
  const { core: pCore, body: pBody, tick: pTick, environment: pEnv, moments: pMoments } = await companion(t, {
    profileMeta: new Map([['local', { name: 'local', ambientChat: true }]]),
  });
  pEnv({ type: 'weather', weather: 'rain', prev: 'clear' });
  pCore.ownerChat.handlePostCombat({ target: 'zombie', killed: true, killCredit: 'self', episode: 1 }); await flush();
  assert.equal(pMoments().at(-1).kind, 'combat_kill');

  pTick(); pEnv({ type: 'weather', weather: 'thunder', prev: 'rain' }); pBody.playerChat('Alex', '在吗？'); await flush();
  assert.equal(pMoments().some((m) => m.kind === 'weather' && m.subject === 'thunder'), false);

  pTick(); pEnv({ type: 'dayPhase', dayPhase: 'dusk', prev: 'day' }); pTick(3000); await flush();
  pEnv({ type: 'dayPhase', dayPhase: 'night', prev: 'dusk' }); await flush();
  assert.equal(pMoments().some((m) => m.kind === 'day_phase'), false); // expired candidate on 3000ms tick + single night episode

  pTick(); pEnv({ type: 'owner_near', player: 'Alex', entityId: 5, awayMs: 70_000 }); await flush();
  assert.equal(pMoments().at(-1).kind, 'owner_near');
  assert.ok(pBody.expressions.some((e) => e.kind === 'wave' && e.entityId === 5));

  pCore.profileMeta.get('local').ambientChat = false;
  pTick(); pEnv({ type: 'weather', weather: 'clear', prev: 'thunder' }); await flush();
  assert.equal(pMoments().some((m) => m.kind === 'weather' && m.subject === 'clear'), false);
  assert.deepEqual(pBody.chatLines, []);
});

test('moment cooldowns (18s default / 8s urgent), EventLog TTL expiry, per-kind superseding, and ephemeral eviction', async (t) => {
  const { core, body, tick, environment, moments } = await companion(t);
  const { ownerChat } = core;
  const sight = (id) => ({ threats: { visibleFusingCreeper: { id, fusing: true, state: 'visible' } } });

  // Manual say applies a brief 5s anti-spam floor on low-priority (<6) cues but does NOT delay urgent (>=6) cues.
  assert.deepEqual(await core.call('say', { text: '刚聊了一句。', request_id: 'say-reset-1' }), { sent: true });
  tick(3_000);
  environment({ type: 'weather', weather: 'rain', prev: 'clear' }); await flush();
  assert.equal(moments().length, 0);

  tick(URGENT_MOMENT_COOLDOWN_MS);
  ownerChat.handleTacticalTransition(null, sight(1)); await flush();
  assert.equal(moments().at(-1).subject, 'creeper');

  // Low-priority weather requires full 18s cooldown after last moment.
  tick(10_000);
  environment({ type: 'weather', weather: 'thunder', prev: 'rain' }); await flush();
  assert.equal(moments().some((m) => m.kind === 'weather'), false);
  tick(DEFAULT_MOMENT_COOLDOWN_MS);
  environment({ type: 'weather', weather: 'clear', prev: 'thunder' }); await flush();
  assert.equal(moments().at(-1).kind, 'weather');

  // Unexpired world_moment wakes attention read; after WORLD_MOMENT_TTL_MS it expires cleanly.
  const fresh = await core.call('get_events', { after: 0, wait_s: 0, wait_mode: 'attention' });
  assert.ok(fresh.events.some((e) => e.type === 'world_moment' && e.kind === 'weather'));
  tick(WORLD_MOMENT_TTL_MS + 100);
  const expired = await core.call('get_events', { after: 0, wait_s: 0, wait_mode: 'attention' });
  assert.equal(expired.events.some((e) => e.type === 'world_moment'), false);

  // EventLog per-kind superseding & ephemeral eviction never set gap: true on attention readers.
  let logNow = 10_000;
  const log = new EventLog({ capacity: 4, clock: () => logNow });
  log.append('world_moment', { kind: 'weather', subject: 'rain', expires_at: logNow + 25_000 }, { ephemeral: true, supersedeKey: 'world_moment:weather' });
  log.append('world_moment', { kind: 'weather', subject: 'thunder', expires_at: logNow + 25_000 }, { ephemeral: true, supersedeKey: 'world_moment:weather' });
  assert.equal(log.rows.filter((r) => r.event.type === 'world_moment').length, 1);
  assert.equal(log.rows[0].event.subject, 'thunder');
  for (let i = 0; i < 5; i++) log.append('query', { text: `q${i}`, local_answered: false });
  const page = log.read(0, 50, { attentionFilter: (ev) => isAttentionEvent(ev, logNow) });
  assert.equal(log.attentionEvictedRanges.some(([lo]) => lo === 2), false);
  assert.ok(page.events.some((e) => e.type === 'query'));

  // mc.say silent step still blocked; micro-expressions blocked while arbiter lease held.
  tick(600);
  const muted = await core.call('run_script', { request_id: 'silent-step', pipeline: { op: 'start', silent: true, steps: [{ id: 's', code: 'return await mc.say({text:"quiet"});', expect: { block: 'air', pos: pos(0) } }] } });
  assert.equal(muted.returned.reason, 'silent');
  const lease = core.arbiter.acquire('busy', core.epoch, AUTONOMY_TIERS.COGNITIVE_TASK, { action: 'mc.dig' });
  assert.equal(ownerChat.triggerMicroExpression('nod'), false);
  core.arbiter.release(lease);
  assert.equal(body.chatLines.length, 1); // only the single manual say()
});

test('multiplayer social chat attention routing, dedup buffer, commitment world_moment, and reply_to dedup', async (t) => {
  const store = new MemoryStore({ dir: makeTempDir(t, 'gemini-ovo-social-') });
  let now = 50_000, invSeq = 1, ironCount = 8;
  const emitted = [];
  const chat = new OwnerChatController({
    getBody: () => ({
      chat: () => { throw new Error('local template chat must never be sent'); },
      slotSnapshot: () => ({ stale: false, epoch: 1, inventorySeq: invSeq, slots: Array.from({ length: 46 }, (_, i) => (i === 9 && ironCount > 0 ? { name: 'iron_ingot', count: ironCount } : null)) }),
      snapshot: () => ({ nearby: [] }),
    }),
    getState: () => C.READY, getEpoch: () => 1, getProfileMeta: () => ({ username: 'GeminiOVO' }),
    getMemoryStore: () => store, getWorldKey: () => 'coop',
    emitWorldMoment: (m) => emitted.push(m),
    ambientChat: true, ambientCooldownMs: 0, clock: () => now,
  });
  chat.handleInventory();

  const s1 = chat.handleSocialChat({ name: 'RandomGuy', text: '给我 4 个铁锭' }, { role: 'stranger', onlinePlayers: 2 });
  assert.deepEqual([s1.decision, s1.attention, s1.commitment, s1.sent, s1.replyText], ['decline_stranger', true, null, false, null]);
  assert.equal(chat.handleSocialChat({ name: 'RandomGuy', text: '给我 4 个铁锭' }, { role: 'stranger', onlinePlayers: 2 }).deduplicated, true);
  now += 25_000;
  const s2 = chat.handleSocialChat({ name: 'RandomGuy', text: '嗨 GeminiOVO' }, { role: 'stranger', onlinePlayers: 3 });
  assert.deepEqual([s2.decision, s2.attention, s2.sent], ['friendly_chat', true, false]);
  now += 25_000;
  const sGroup = chat.handleSocialChat({ name: 'Alice', text: '今天天气不错啊大家' }, { role: 'friend', channel: 'public', onlinePlayers: 5 });
  assert.deepEqual([sGroup.decision, sGroup.attention, sGroup.sent], ['observe_only', false, false]);
  now += 25_000;
  const sFriend = chat.handleSocialChat({ name: 'Alice', text: '帮我带点 4 个铁锭' }, { role: 'friend', channel: 'whisper', onlinePlayers: 5 });
  assert.deepEqual([sFriend.decision, sFriend.attention, sFriend.commitment, sFriend.commitmentRequest?.item, sFriend.commitmentRequest?.count], ['commitment_requested', true, null, 'iron_ingot', 4]);
  now += 25_000;
  const sOwner = chat.handleSocialChat({ name: 'Boss', text: '给我 2 个面包' }, { role: 'owner', onlinePlayers: 2 });
  assert.ok(sOwner.decision === 'commitment_recorded' && sOwner.commitment?.id && sOwner.sent === false);

  // Commitment verification emits commitment_fulfilled world_moment (never calls body.chat).
  store.addCommitment('coop', { player: 'Alice', role: 'friend', kind: 'deliver', item: 'iron_ingot', count: 4, targetPos: pos(1, 64, 1), dimension: 'overworld' });
  store.addCommitment('coop', { player: 'Alice', role: 'friend', kind: 'deliver', item: 'iron_ingot', count: 4, targetPos: pos(1, 64, 1), dimension: 'overworld' });
  now += 5000; invSeq++; ironCount = 2; chat.handleInventory();
  chat.verifyCommitmentsFromContainerSnapshot({ containerKey: 'overworld|1,64,1', items: [{ name: 'iron_ingot', count: 0 }] }, now);
  chat.verifyCommitmentsFromContainerSnapshot({ containerKey: 'overworld|1,64,1', items: [{ name: 'iron_ingot', count: 10 }] }, now + 100);
  assert.equal(store.listCommitments('coop', { player: 'Alice', status: 'open' }).length, 2);

  assert.equal(chat.verifyCommitmentsFromDropReceipt({ toPlayer: 'Bob', item: 'iron_ingot', count: 4, status: 'ok', effects: FX.CONFIRMED }, now).length, 0);
  const okDrop = chat.verifyCommitmentsFromDropReceipt({ toPlayer: 'Alice', item: 'iron_ingot', count: 4, status: 'ok', effects: FX.CONFIRMED }, now + 200);
  assert.equal(okDrop.length, 1);
  await flush();
  assert.equal(emitted.at(-1).kind, 'commitment_fulfilled');
  assert.equal(emitted.at(-1).via, 'mc.drop');

  store.addCommitment('coop', { player: 'Bob', role: 'friend', kind: 'deliver', item: 'coal', count: 6, targetPos: pos(5, 64, 5), dimension: 'overworld' });
  const okChest = chat.verifyCommitmentsFromContainerReceipt({ containerKey: 'overworld|5,64,5', pos: pos(5, 64, 5), dimension: 'overworld', deltaByItem: { coal: 6 }, confirmedWrite: true }, now + 300);
  assert.equal(okChest.length, 1);
  await flush();
  assert.equal(emitted.at(-1).kind, 'commitment_fulfilled');
  assert.equal(emitted.at(-1).via, 'container_write');

  // DaemonCore routes addressed social chat to attention wake & reply_to suppresses duplicate wakes.
  const { core: sCore, body: sBody } = await companion(t, { friends: ['Alice'] });
  const startSeq = sCore.events.seq;
  sBody.playerChat('Alice', '嗨 GeminiOVO，在挖矿吗？');
  const p1 = await sCore.call('get_events', { after: startSeq, wait_s: 0, wait_mode: 'attention' });
  const socialEv = p1.events.find((e) => e.type === 'chat' && e.attention === true);
  assert.ok(socialEv && socialEv.role === 'friend' && socialEv.social_decision === 'friendly_chat');
  assert.deepEqual(sBody.chatLines, []);
  await sCore.call('say', { text: '在呢，刚挖完一片石头。', request_id: 'reply-alice', reply_to: socialEv.seq });
  const p2 = await sCore.call('get_events', { after: startSeq, wait_s: 0, wait_mode: 'attention' });
  assert.equal(p2.events.some((e) => e.seq === socialEv.seq), false);

  for (let i = 0; i < 12; i++) { now += 100; chat.handleSocialChat({ name: `Player${i}`, text: `hello ${i}` }, { role: 'stranger', onlinePlayers: 5 }); }
  assert.equal(chat.getSocialBuffer().length, 8);
});

test('chat-wakeup: 1ms early wakeup for casual/social chat, sync-chain delivery, reply_latency_ms, EventLog protection, and halt details', async (t) => {
  // 1. Mid-run_script casual chat & addressed social chat wake in ~1ms without interrupting background job.
  for (const kind of ['casual', 'social']) {
    const task = Promise.withResolvers();
    const { core, body } = await companion(t, {
      ambientChat: false,
      friends: ['Alice'],
      syncWaitMs: 3_000,
      runner: { start: () => ({ done: task.promise, stop: () => { task.resolve({ state: 'stopped', effects: FX.CONFIRMED }); return task.promise; } }) },
    });
    t.after(() => task.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: 7 }));
    const runP = core.call('run_script', { code: 'long_work', request_id: `wake-${kind}` });
    await flush();
    const t0 = performance.now();
    if (kind === 'casual') body.playerChat('Alex', '今天挖到铁了吗？');
    else body.playerChat('Alice', '嗨 GeminiOVO，在忙吗？');
    const res = await runP;
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 500, `${kind} should wake immediately, took ${elapsedMs}ms`);
    assert.equal(res.state, 'running');
    assert.equal(res.owner_query_pending, undefined);
    assert.equal(res.pending_queries?.length, 1);
    assert.equal(res.pending_queries[0].owner_intent, kind === 'casual' ? 'chat' : 'social');
    assert.ok(core.active && !core.active.stopping && !core.active.yieldRequested);
    task.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: 7 });
    assert.equal((await core.jobs.get(res.job_id).done).returned, 7);
  }

  // 2. Consecutive sync run_script calls carry unread casual/social chat in pending_queries.
  {
    const { core, body } = await companion(t, { ambientChat: false, friends: ['Alice'] });
    body.playerChat('Alex', '顺便问下包里满了吗');
    const chatSeq = core.events.seq;
    const syncRes = await core.call('run_script', { code: 'return 99;', request_id: 'sync-chain-1' });
    assert.equal(syncRes.state, 'ok');
    assert.equal(syncRes.returned, 99);
    assert.equal(syncRes.owner_query_pending, undefined);
    assert.ok(syncRes.pending_queries?.some((q) => q.seq === chatSeq && q.owner_intent === 'chat'));
  }

  // 3. reply_latency_ms records real latency once per reply_to (for both owner query and social chat).
  {
    const { core, body, tick } = await companion(t, { ambientChat: false, friends: ['Alice'] });
    body.playerChat('Alex', '在吗？');
    const qSeq = core.events.seq;
    tick(250);
    await core.call('say', { text: '在的，刚挖完。', request_id: 'lat-1', reply_to: qSeq });
    tick(LIMITS.SAY_MIN_INTERVAL_MS + 10);
    // Duplicate reply_to with new request_id must not double-record latency.
    await core.call('say', { text: '还有啥事？', request_id: 'lat-2', reply_to: qSeq });
    body.playerChat('Alice', '嗨 GeminiOVO');
    const sSeq = core.events.seq;
    tick(LIMITS.SAY_MIN_INTERVAL_MS + 100);
    await core.call('say', { text: '嗨 Alice', request_id: 'lat-3', reply_to: sSeq });
    const lat = core.metricsSnapshot().smoothness.companion_chat.reply_latency_ms;
    assert.equal(lat.calls, 2);
    assert.equal(lat.p50_ms, 250);
    assert.equal(lat.max_ms, LIMITS.SAY_MIN_INTERVAL_MS + 100);
  }

  // 4. EventLog protects unread query and chat(attention: true) from eviction before non-chat rows.
  {
    const log = new EventLog({ capacity: 5 });
    const q = log.append('query', { name: 'Alex', text: '在吗' });
    const s = log.append('chat', { name: 'Alice', text: '嗨 GeminiOVO', attention: true });
    for (let i = 0; i < 10; i++) {
      log.append(i % 2 === 0 ? 'reflex' : 'job_finished', { step: i }, { noise: false });
    }
    const retainedSeqs = log.rows.map((r) => r.event.seq);
    assert.ok(retainedSeqs.includes(q.seq), 'unread query must be protected from eviction');
    assert.ok(retainedSeqs.includes(s.seq), 'unread attention chat must be protected from eviction');
    assert.equal(log.rows.length, 5);

    // 4b. When capacity is filled with already-read chats, arriving non-chat events must NOT self-evict.
    const fullChatLog = new EventLog({ capacity: 4 });
    let lastChatSeq = 0;
    for (let i = 0; i < 4; i++) {
      lastChatSeq = fullChatLog.append('query', { name: 'Alex', text: `msg-${i}`, owner_intent: 'chat' }, { noise: false }).seq;
    }
    fullChatLog.read(lastChatSeq);
    const fin = fullChatLog.append('job_finished', { job_id: 'j1', state: 'ok' }, { noise: false });
    assert.ok(fullChatLog.rows.some((r) => r.event.seq === fin.seq), 'arriving job_finished must not be evicted by read chats');
    assert.equal(fullChatLog.rows.length, 4);
  }

  // 5. owner_halt_unacknowledged carries halt chat payload in ContractError.details.
  {
    const { core, body } = await companion(t, { ambientChat: false });
    body.playerChat('Alex', '先停一下，别挖了');
    const haltSeq = core.stopLatch.haltQuerySeq;
    await assert.rejects(
      core.call('run_script', { code: 'return 1;', request_id: 'halt-detail-1' }),
      (err) => {
        assert.equal(err?.code, E.INTERRUPTED);
        assert.equal(err?.details?.reason, 'owner_halt_unacknowledged');
        assert.equal(err?.details?.halt_query_seq, haltSeq);
        assert.equal(err?.details?.halt_query?.text, '先停一下，别挖了');
        assert.equal(err?.details?.halt_query?.name, 'Alex');
        assert.equal(err?.details?.pending_queries?.[0]?.seq, haltSeq);
        assert.equal(err?.details?.pending_queries?.[0]?.text, '先停一下，别挖了');
        return true;
      },
    );
  }
});

test('Wave 1C: 60s/20s moment cooldowns, world_moment piggybacks without waking attention wait, and playbook chat privilege removed', async (t) => {
  assert.equal(DEFAULT_MOMENT_COOLDOWN_MS, 60_000);
  assert.equal(URGENT_MOMENT_COOLDOWN_MS, 20_000);

  // 1. Track A: playbook lane no longer bypasses cooldown; script speech does not clear pending world_moment candidate.
  {
    const { core, tick, environment, moments } = await companion(t);
    assert.equal(core.ownerChat.canSpeak({ lane: 'playbook' }), false);
    tick(DEFAULT_MOMENT_COOLDOWN_MS);
    environment({ type: 'weather', weather: 'rain', prev: 'clear' });
    core.ownerChat.recordSpeech({ lane: 'script' });
    await flush();
    assert.equal(moments().some((m) => m.kind === 'weather' && m.subject === 'rain'), true, 'script speech must not clear pending world_moment candidate');
  }

  // 2. Track B: normal world_moment does NOT wake blocking get_events(attention), but piggybacks on next wake; urgent boss_sighting wakes immediately.
  {
    const task = Promise.withResolvers();
    const { core, tick, environment } = await companion(t, {
      syncWaitMs: 5,
      runner: { start: () => ({ done: task.promise, stop: () => { task.resolve({ state: 'stopped', effects: FX.CONFIRMED }); return task.promise; } }) },
    });
    t.after(() => task.resolve({ state: 'ok', effects: FX.CONFIRMED }));

    const runRes = await core.call('run_script', { code: 'work', request_id: 'wm-piggy-1', sync_wait_ms: 0 });
    assert.equal(runRes.state, 'running');
    const afterStart = core.events.seq;

    let woken = false;
    const waitP = core.call('get_events', { after: afterStart, wait_s: 3, wait_mode: 'attention' }).then((page) => {
      woken = true;
      return page;
    });

    tick(DEFAULT_MOMENT_COOLDOWN_MS);
    environment({ type: 'weather', weather: 'rain', prev: 'clear' });
    await flush();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(woken, false, 'non-urgent world_moment must not wake attention wait early');

    // Completing the job wakes attention wait and piggybacks the unexpired weather world_moment!
    task.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { done: true } });
    const page = await waitP;
    assert.ok(page.events.some((e) => e.type === 'job_finished' && e.job_id === runRes.job_id));
    assert.ok(page.events.some((e) => e.type === 'world_moment' && e.kind === 'weather' && e.subject === 'rain'));

    // Urgent boss_sighting wakes attention wait immediately.
    const afterBoss = core.events.seq;
    const t0 = performance.now();
    const bossWait = core.call('get_events', { after: afterBoss, wait_s: 3, wait_mode: 'attention' });
    tick(URGENT_MOMENT_COOLDOWN_MS);
    core.ownerChat.handleBossSighting({ name: 'warden', entityId: 99, pos: pos(5, 64, 5) });
    await flush();
    const bossPage = await bossWait;
    assert.ok(performance.now() - t0 < 1000, 'urgent boss_sighting must wake immediately');
    assert.ok(bossPage.events.some((e) => e.type === 'world_moment' && e.kind === 'boss_sighting' && e.subject === 'warden'));
  }
});
