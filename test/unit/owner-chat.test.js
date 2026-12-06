import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { CONNECTION_STATES as C, EFFECT_CERTAINTY as FX, ERROR_CODES as E, LIMITS } from '../../dist/contracts/index.js';
import { DaemonCore, EventLog, MemoryStore, isAttentionEvent } from '../../dist/daemon/index.js';
import { OwnerChatController, classifyOwnerOrder, isOwnerDirectiveOrCorrection } from '../../dist/daemon/owner-chat.js';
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
    body, owners: new OwnerRegistry({ owners: ['Alex'] }),
    commandPolicy: new CommandPolicy({ clock: () => now }), tracePath: null, ...options,
  });
  core.ownerChat.clock = () => now;
  t.after(() => core.close());
  if (options.autoConnect !== false) await core.call('connect', { profile: 'local' });
  return {
    core, body,
    tick: (ms = 18_000) => { now += ms; },
    environment: (evt) => body.emit('environment', { epoch: core.epoch, ...evt }),
  };
}

function makeController(overrides = {}) {
  let now = overrides.now ?? 10_000;
  let snap = overrides.snap ?? {
    pos: { x: 92.5, y: 64, z: 16.5 }, dimension: 'overworld', health: 20, food: 18, emptySlots: 28,
    inventory: { wheat_seeds: 27, sugar_cane: 4 },
    equipment: { hand: 'stone_hoe', offhand: null, head: null, torso: null, legs: null, feet: null },
    nearby: [], inWater: false, breathState: 'stable', activeReflex: null,
  };
  let activeJob = overrides.activeJob ?? null, lastIssue = overrides.lastIssue ?? null;
  let halted = overrides.halted ?? false, baseAnchor = overrides.baseAnchor ?? null;
  let missionProgress = overrides.missionProgress ?? null, containers = overrides.containers ?? [];
  const chats = [], ackCalls = [], metrics = [];
  const controller = new OwnerChatController({
    getBody: () => ({
      snapshot: () => snap, dimension: () => snap?.dimension ?? null,
      chat: (line) => { chats.push(line); }, nearbyEntities: () => [], knownContainers: () => containers,
    }),
    getEvents: () => ({
      markQueryLocalAcked: (seq, safeText, opts = {}) => { ackCalls.push({ seq, safeText, answered: Boolean(opts.answered) }); return true; },
      clearQueryLocalAcked: () => {}, isQueryLocalAcked: () => false,
    }),
    getStopLatch: () => ({ halted }), getArbiter: () => ({ lease: null }),
    getActiveJob: () => activeJob, getActiveMissionProgress: () => missionProgress, getBaseAnchor: () => baseAnchor,
    getState: () => C.READY, getEpoch: () => 1, getLastIssue: () => lastIssue,
    getMetrics: () => ({ recordCompanionChat: (m) => metrics.push(m) }),
    ownerAckCooldownMs: 0, clock: () => now,
  });
  return {
    controller, chats, ackCalls, metrics,
    setSnap: (next) => { snap = next === null ? null : { ...snap, ...next }; },
    setActiveJob: (v) => { activeJob = v; }, setLastIssue: (v) => { lastIssue = v; },
    setHalted: (v) => { halted = v; }, setBaseAnchor: (v) => { baseAnchor = v; },
    setMissionProgress: (v) => { missionProgress = v; }, setContainers: (v) => { containers = v; },
    advance: (ms) => { now += ms; },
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
  ]) {
    assert.equal(classifyOwnerOrder(line), null, line);
  }
});

test('Tier-1 factual replies cover activity, OBJECTIVE_BLOCKED, vitals, gear, location/home, mission_quota, and zero boilerplate', async () => {
  const h = makeController({ lastIssue: { reason: 'OBJECTIVE_BLOCKED', at: 9500 } });
  const rawCodeRe = new RegExp(`\\b(?:${Object.values(E).join('|')})\\b|out_of_reach|unconfirmed_effect`);

  // OBJECTIVE_BLOCKED renders dedicated natural Chinese phrasing without generic or unconfirmed fallback.
  const objIssue = h.controller._snapshotContext().recentIssue;
  assert.ok(objIssue && !objIssue.includes('服务端确认') && !objIssue.includes('小状况卡了一下'));

  // Activity states: water recovering, drowning reflex, combat reflex, generic reflex, idle, halted.
  h.setSnap({ inWater: false, breathState: 'recovering', activeReflex: null });
  const pRec = h.controller.prepareOwnerQuery({ name: 'Alex', text: '你在干啥？' }, { epoch: 1 });
  assert.equal(pRec.answered, true);
  assert.match(pRec.local_ack_text, /喘过气/);
  assert.doesNotMatch(pRec.local_ack_text, rawCodeRe);

  h.advance(600);
  h.setSnap({ inWater: true, breathState: 'danger', activeReflex: { tier: 20, action: 'mc.move', hazard: 'drowning' } });
  assert.match(h.controller.prepareOwnerQuery({ name: 'Alex', text: '在干嘛' }, { epoch: 1 }).local_ack_text, /水|喘气|躲/);
  h.setSnap({ inWater: false, breathState: 'stable', activeReflex: { action: 'mc.attack', target: 'zombie' } });
  assert.match(h.controller.buildTier1Reply('activity', '在干嘛'), /僵尸/);
  h.setSnap({ activeReflex: { action: 'mc.move' } });
  assert.match(h.controller.buildTier1Reply('activity', '在干嘛'), /危险/);
  h.setSnap({ activeReflex: null });
  assert.match(h.controller.buildTier1Reply('activity', '找到没'), /空闲/);
  h.setHalted(true);
  assert.match(h.controller.buildTier1Reply('activity', '在干嘛'), /收手/);
  h.setHalted(false);

  // Vitals: precedence over inventory, enderman neutrality vs real hostile, gear partial-slot guard.
  h.setSnap({ health: 14, food: 16, nearby: [{ id: 88, name: 'enderman', type: 'hostile', pos: pos(93) }] });
  const endermanVitals = h.controller.buildTier1Reply('vitals', '还有多少血？');
  assert.match(endermanVitals, /血量 14\/20/);
  assert.doesNotMatch(endermanVitals, /敌怪/);
  h.setSnap({ nearby: [{ id: 89, name: 'zombie', type: 'mob', pos: pos(93) }] });
  assert.match(h.controller.buildTier1Reply('vitals', '饱食度还有多少？'), /饱食 16\/20.*附近有 1 只敌怪/);

  h.setSnap({ equipment: { hand: 'iron_pickaxe', offhand: 'shield', head: 'iron_helmet', torso: 'iron_chestplate', legs: null, feet: null } });
  const gearLine = h.controller.buildTier1Reply('gear', '身上穿什么装备');
  assert.match(gearLine, /主手拿着铁镐.*副手拿着盾牌.*铁头盔、铁胸甲/);
  assert.doesNotMatch(gearLine, /iron_pickaxe|shield/);
  h.setSnap({ equipment: { hand: 'iron_pickaxe' } });
  assert.equal(h.controller.buildTier1Reply('gear', '副手拿着什么'), null);

  // Location & home checks: outside radius, inside radius, cross-dimension, missing anchor.
  h.setBaseAnchor({ x: 0, y: 64, z: 0, dimension: 'overworld', radius: 24 });
  h.setSnap({ pos: pos(80, 64, 0), dimension: 'overworld' });
  assert.match(h.controller.buildTier1Reply('location', '你到哪了没看到你'), /\(80, 64, 0\)/);
  assert.match(h.controller.buildTier1Reply('location', '回来了吗'), /还没到家.*80 格/);
  h.setSnap({ pos: pos(5, 64, 0) });
  assert.match(h.controller.buildTier1Reply('location', '回来了吗'), /已经回到家附近/);
  h.setSnap({ dimension: 'the_nether' });
  assert.match(h.controller.buildTier1Reply('location', '回来了吗'), /下界.*家在主世界/);
  h.setBaseAnchor(null);
  assert.equal(h.controller.buildTier1Reply('location', '回来了吗'), null);

  // Mission quota answers only when active host target exists; non-factual messages & stops never emit delayed boilerplate.
  h.setMissionProgress({ playbook: 'gather', item: 'wheat_seeds', target: 20, confirmed: 6, remaining: 14 });
  h.advance(600);
  assert.match(h.controller.prepareOwnerQuery({ name: 'Alex', text: '你到底要弄多少种子？' }, { epoch: 1 }).local_ack_text, /20.*6.*14|14.*20.*6/);
  h.setMissionProgress({ item: 'diamond', target: 32, confirmed: 32, remaining: 0 });
  h.advance(600);
  assert.match(h.controller.prepareOwnerQuery({ name: 'Alex', text: '还差多少钻石？' }, { epoch: 1 }).local_ack_text, /32.*齐啦/);
  h.setMissionProgress(null);
  assert.equal(h.controller.prepareOwnerQuery({ name: 'Alex', text: '你到底要弄多少种子？' }, { epoch: 1 }).local_acked, false);

  const beforeChats = h.chats.length;
  for (const [idx, text] of ['快点挖啊', '不是种地吗你怎么又在矿洞里？？？', '你做个船不就行了', '遇到怪你直接上去打啊退什么'].entries()) {
    const prep = h.controller.prepareOwnerQuery({ name: 'Alex', text }, { epoch: 1 });
    assert.equal(prep.local_acked, false, text);
    h.controller.afterQueryAppended({ seq: 50 + idx }, { name: 'Alex', text }, prep);
  }
  assert.deepEqual(h.controller.prepareOwnerQuery({ name: 'Alex', text: '别做了停下' }, { epoch: 1 }), { local_acked: false, answered: false, kind: 'stop' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.chats.length, beforeChats);

  // Missing snapshot vitals never mark answered: true; spawn flush renders fresh READY coordinates.
  const noSnap = makeController({ snap: { pos: null, dimension: 'overworld', health: null, food: null, inventory: null, equipment: null, nearby: [] } });
  assert.equal(noSnap.controller.prepareOwnerQuery({ name: 'Alex', text: '血量多少？' }, { epoch: 1 }).answered, false);
  const sp = noSnap.controller.prepareOwnerQuery({ name: 'Alex', text: '你在哪？' }, { epoch: 1, isSpawning: true });
  assert.equal(sp.kind, 'tier1_deferred_spawn');
  noSnap.controller.afterQueryAppended({ seq: 9 }, { name: 'Alex', text: '你在哪？' }, sp);
  noSnap.setSnap({ pos: { x: 12, y: 65, z: -4 }, health: 20, food: 20 });
  noSnap.controller.flushDeferredSpawnAcks();
  assert.match(noSnap.chats.at(-1), /\(12, 65, -4\)/);
  assert.equal(noSnap.ackCalls.find((c) => c.seq === 9)?.answered, true);
});

test('inventory-responder & container-memory handle categories, tools/furnace, unknown items, and uninspected/empty chests', () => {
  const h = makeController({
    snap: {
      pos: pos(10), dimension: 'overworld', health: 20, food: 20, emptySlots: 28, nearby: [],
      inventory: { diamond: 2, diamond_pickaxe: 1, diamond_chestplate: 1, raw_iron: 5, coal: 2, cobblestone: 64, furnace: 1, wheat_seeds: 27 },
    },
  });
  const diamondLine = h.controller._summarizeInventory('包里有多少钻石');
  assert.match(diamondLine, /钻石共 2 个（钻石 2）/);
  assert.doesNotMatch(diamondLine, /diamond_pickaxe|钻石镐|钻石胸甲/);
  assert.match(h.controller._summarizeInventory('挖了多少铁'), /粗铁 5/);
  assert.doesNotMatch(h.controller._summarizeInventory('挖到矿了吗'), /圆石/);
  assert.match(h.controller._summarizeInventory('包里有小麦种子吗？'), /小麦种子 27个/);
  assert.equal(h.controller.classifyTier1('包里有熔炉吗'), 'inventory');
  assert.match(h.controller._summarizeInventory('包里有炉子吗'), /熔炉/);

  const toolCheck = makeController({ snap: { pos: pos(0), inventory: { cobblestone: 64, dirt: 48, furnace: 1, stick: 4 }, emptySlots: 31 } });
  assert.match(toolCheck.controller._summarizeInventory('身上有工具吗'), /没有工具/);
  assert.match(toolCheck.controller._summarizeInventory('包里有小麦种子吗？'), /没有小麦种子/);
  assert.match(toolCheck.controller._summarizeInventory('种子够了吗？'), /没有种子/);
  assert.equal(toolCheck.controller._summarizeInventory('包里有末影龙蛋吗'), null);
  assert.match(toolCheck.controller._summarizeInventory('包里有什么'), /圆石/);
  toolCheck.setSnap({ inventory: {}, emptySlots: 36, stale: true });
  assert.match(toolCheck.controller._summarizeInventory('包里有什么'), /空.*滞后/);

  // Container motives, methods, corrections & commands ALWAYS defer.
  const chest = { pos: { x: 3, y: 64, z: 1 }, containerType: 'chest', items: [{ name: 'iron_ingot', count: 12 }, { name: 'raw_iron', count: 3 }] };
  for (const list of [[], [chest]]) {
    h.setContainers(list);
    for (const text of ['放箱子做什么', '放箱子做啥', '为什么放箱子', '怎么往箱子里放铁？', '不是箱子里有铁吗？', '箱子里还有多少铁？拿给我。', '把铁放箱子里']) {
      assert.equal(h.controller.classifyTier1(text), null, text);
      assert.equal(h.controller.prepareOwnerQuery({ name: 'Alex', text }, { epoch: 1 }).kind, 'defer_to_brain', text);
    }
  }
  assert.match(h.controller.prepareOwnerQuery({ name: 'Alex', text: '箱子里还有多少铁？' }, { epoch: 1 }).local_ack_text, /上次.*铁锭 12个.*15 个/);
  h.advance(600);
  const ingots = h.controller.prepareOwnerQuery({ name: 'Alex', text: '箱子里还有多少铁锭？' }, { epoch: 1 }).local_ack_text;
  assert.match(ingots, /铁锭 12个/); assert.doesNotMatch(ingots, /粗铁/);
  h.advance(600);
  assert.match(h.controller.prepareOwnerQuery({ name: 'Alex', text: '铁放在哪个箱子？' }, { epoch: 1 }).local_ack_text, /\(3, 64, 1\)/);
  h.advance(600);
  assert.match(h.controller.prepareOwnerQuery({ name: 'Alex', text: '箱子在哪儿？' }, { epoch: 1 }).local_ack_text, /\(3, 64, 1\)/);
  assert.match(h.controller._summarizeContainers('箱子里有多少东西？'), /共 15 个/);
  assert.match(h.controller._summarizeContainers('箱子里有钻石吗？'), /没.*钻石/);

  // Uninspected chest stays pending; inspected empty chest answers on spawn flush.
  const emptyH = makeController(), msg = { name: 'Alex', text: '箱子里有啥？' };
  assert.deepEqual(emptyH.controller.buildTier1Outcome('containers', msg.text), { text: null, answered: false });
  emptyH.controller.afterQueryAppended({ seq: 1 }, msg, emptyH.controller.prepareOwnerQuery(msg, { epoch: 1, isSpawning: true }));
  emptyH.controller.flushDeferredSpawnAcks();
  assert.deepEqual(emptyH.chats, []);
  emptyH.controller.afterQueryAppended({ seq: 2 }, msg, emptyH.controller.prepareOwnerQuery(msg, { epoch: 1, isSpawning: true }));
  emptyH.setContainers([{ pos: { x: 3, y: 64, z: 1 }, items: [] }]);
  emptyH.controller.flushDeferredSpawnAcks();
  assert.match(emptyH.chats[0], /上次.*空/);
  assert.deepEqual(emptyH.ackCalls.map(({ seq, answered }) => [seq, answered]), [[2, true]]);
});

test('async body.chat settlement/rejection, SPAWNING deferral, cancelPendingAcks, and EventLog clearQueryLocalAcked idempotency', async (t) => {
  const { core, body, tick } = await companion(t, { ownerAckCooldownMs: 5000 });
  const origChat = body.chat.bind(body);

  body.chat = () => { throw new Error('sync_boom'); };
  body.playerChat('Alex', '你在哪？');
  assert.equal(core.events.rows.at(-1).event.local_acked, false);
  body.chat = null;
  body.playerChat('Alex', '在吗');
  assert.equal(core.events.rows.at(-1).event.local_acked, false);

  // Async pending Promise keeps local_acked: false until resolve; rejection reverts pending state & cooldown.
  const rejGate = Promise.withResolvers();
  body.chat = () => rejGate.promise;
  body.playerChat('Alex', '你在哪？');
  const q1 = core.events.rows.at(-1).event;
  assert.deepEqual([q1.local_acked, q1.local_answer_pending], [false, true]);
  rejGate.reject(new Error('send_fail'));
  await flush();
  const q1After = core.events.rows.at(-1).event;
  assert.deepEqual([q1After.local_answer_pending, q1After.local_answered], [undefined, false]);

  const resGate = Promise.withResolvers();
  body.chat = (line) => resGate.promise.then(() => origChat(line));
  body.playerChat('Alex', '你在哪？');
  const q2 = core.events.rows.at(-1).event;
  assert.equal(q2.local_acked, false);
  resGate.resolve(); await flush(); await flush();
  const q2After = core.events.rows.at(-1).event;
  assert.deepEqual([q2After.local_acked, q2After.local_answered, q2After.local_ack_text.length > 0], [true, true, true]);

  // SPAWNING queues Tier-1 reply and flushes asynchronously on READY; cancelPendingAcks suppresses specific seq.
  tick(5000);
  const spawnGate = Promise.withResolvers(), defChatGate = Promise.withResolvers();
  body.waitForSpawn = () => spawnGate.promise;
  body.chat = (line) => defChatGate.promise.then(() => origChat(line));
  body.emit('lifecycle', { epoch: core.epoch, type: 'respawn' });
  await flush();
  assert.equal(core.state, 'spawning');
  body.playerChat('Alex', '你在哪？');
  const qCancel = core.events.rows.at(-1).event.seq;
  core.ownerChat.cancelPendingAcks({ replyTo: qCancel });
  body.playerChat('Alex', '在吗');
  const qSpawn = core.events.rows.at(-1).event;
  assert.equal(qSpawn.local_acked, false);
  spawnGate.resolve(); await flush();
  assert.deepEqual([core.state, qSpawn.local_acked], ['ready', false]);
  defChatGate.resolve(); await flush(); await flush();
  assert.equal(core.events.rows.find((r) => r.event.seq === qSpawn.seq).event.local_acked, true);
  assert.equal(core.events.rows.find((r) => r.event.seq === qCancel).event.local_acked, false);

  // EventLog.clearQueryLocalAcked idempotency after clearPendingLocalAnswers + brain read (Review MF-3).
  const evLog = new EventLog({ capacity: 50 });
  const ev = evLog.append('query', { username: 'Owner', text: 'where?', role: 'owner', local_acked: true, local_answer_pending: true });
  assert.equal(evLog.clearPendingLocalAnswers(), 1);
  const firstRead = evLog.read(0, 50, { attentionFilter: isAttentionEvent });
  assert.equal(firstRead.events[0].seq, ev.seq);
  assert.equal(evLog.clearQueryLocalAcked(ev.seq), false);
  assert.equal(evLog.read(firstRead.next_cursor, 50, { attentionFilter: isAttentionEvent }).events.length, 0);
});

test('owner vs guest isolation, say sanitization/idempotency/rate-limit, ownerAck opt-out, and mc.say cap', async (t) => {
  const spawn = Promise.withResolvers(), body = new FakeBodyAdapter({ position: pos(12, 64, -8) });
  body.waitForSpawn = () => spawn.promise;
  const { core, tick } = await companion(t, { body, autoConnect: false, ownerAckCooldownMs: 500 });

  const connP = core.call('connect', { profile: 'local' });
  await Promise.resolve(); await Promise.resolve();
  await assert.rejects(core.call('say', { text: 'hey', request_id: 'r1' }), { code: E.NOT_CONNECTED });
  spawn.resolve(); await connP;

  // Guest isolation: guests emit chat (not query), never trigger owner-ack or StopLatch, and stranger orders get polite refusal.
  body.playerChat('Guest', '你在哪？'); body.playerChat('Guest', '停手');
  assert.deepEqual([core.events.rows.at(-1).event.type, core.stopLatch.halted], ['chat', false]);
  assert.ok(body.chatLines.length <= 1 && (body.chatLines.length === 0 || /主人/.test(body.chatLines[0])));
  tick(LIMITS.SAY_MIN_INTERVAL_MS);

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

  // ownerAck: false opt-out & in-script mc.say 600ms rate_limited + SCRIPT_MAX_SAY_CALLS (5) cap.
  const rateBody = new FakeBodyAdapter();
  const { core: rateCore } = await companion(t, { body: rateBody, ownerAck: false });
  rateBody.playerChat('Alex', '你在吗？'); await flush();
  assert.equal(rateBody.chatLines.length, 0);
  const rateRes = await rateCore.call('run_script', {
    request_id: 'mc-say-rate', processed_after: rateCore.events.seq,
    code: 'return [await mc.say({ text: "first" }), await mc.say({ text: "too fast" })];',
  });
  assert.deepEqual([rateRes.returned[0].sent, rateRes.returned[1].reason], [true, 'rate_limited']);

  let bNow = 10_000;
  const budgetCore = new DaemonCore({ body: new FakeBodyAdapter(), commandPolicy: new CommandPolicy({ clock: () => (bNow += 1000) }), ownerAck: false, tracePath: null });
  t.after(() => budgetCore.close());
  await budgetCore.call('connect', { profile: 'local' });
  const sayBudget = await budgetCore.call('run_script', {
    request_id: 'mc-say-cap', code: 'const o=[]; for (let i=0;i<7;i++) o.push(await mc.say({text:"step "+i})); return o;',
  });
  assert.equal(sayBudget.returned.slice(0, 5).every((r) => r.sent === true), true);
  assert.deepEqual([sayBudget.returned[5].reason, sayBudget.returned[6].reason], ['say_limit', 'say_limit']);
});

test('owner_query_yield, owner_hold, backlog deferral, non-directive persistence, and StopLatch 2-axis fence', async (t) => {
  // 1. Passive feedback, guest orders, chest facts, purpose questions, and Tier-1 cooldown/fail keep active work running.
  {
    const entered = Promise.withResolvers(), finish = Promise.withResolvers();
    const { core, body, tick } = await companion(t, { ownerAckCooldownMs: 5000, ambientChat: false });
    t.after(() => finish.resolve());
    body.setBlock(pos(2, 64, 2), 'chest'); body.setContainer(pos(2, 64, 2), { 0: { name: 'iron_ingot', count: 12 } });
    const origExec = body.execute.bind(body);
    body.execute = async (cap, args, ctx) => cap === 'mc.wait' ? (entered.resolve(ctx), await finish.promise, ctx.guard(), {}) : origExec(cap, args, ctx);
    const yieldSpy = t.mock.method(core, '_requestOwnerSoftYield');
    const work = core.call('run_script', { request_id: 'persist', code: 'await mc.wait({durationMs:80}); return 42;' });
    const ctx = await entered.promise, job = core.active, stopGen = core.stopLatch.stopGeneration;

    for (const line of ['快点啊', '怎么又在绕圈圈', '什么情况', '箱子里还有多少铁？', '为什么要放箱子？']) body.playerChat('Alex', line);
    body.playerChat('Guest', '停手'); body.playerChat('Guest', '改去挖钻石');
    body.playerChat('Alex', '血量多少？');
    tick(5000); body.chat = () => Promise.reject(new Error('wire fail')); body.playerChat('Alex', '在吗');
    await flush();

    assert.deepEqual([yieldSpy.mock.callCount(), core.active === job, ctx.signal.aborted, core.stopLatch.halted, core.stopLatch.stopGeneration], [0, true, false, false, stopGen]);
    assert.ok(core.metricsSnapshot().smoothness.companion_chat.non_directive_no_interruptions >= 6);
    finish.resolve();
    assert.equal((await work).returned, 42);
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
      ownerAck: false, syncWaitMs: 5,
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

test('post-combat, vital escape, milestone, and verified gift/pickup ambient narration', async (t) => {
  const { core, body, tick } = await companion(t);
  let result = { target: 'zombie', killed: true, killCredit: 'self', status: 'ok', effects: 'confirmed' };
  body.execute = async () => result;
  const origChat = body.chat.bind(body);
  body.chat = (line) => { assert.equal(core.arbiter.lease, null); return origChat(line); };
  const fight = (targetId, silent = false) => core.runReflex({
    id: 'mc.attack', args: { target: 'zombie' }, tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration, targetId, silent,
  });
  await fight(1); assert.match(body.chatLines[0], /解决.*僵尸/);
  tick(); await fight(1); assert.equal(body.chatLines.length, 1);
  result = { ...result, killCredit: 'unknown' };
  await fight(2); assert.match(body.chatLines.at(-1), /僵尸.*倒下/); assert.doesNotMatch(body.chatLines.at(-1), /我.*(?:解决|击杀)/);
  tick(); await fight(3, true);
  result = { ...result, effects: 'unknown' }; await fight(4);
  assert.equal(body.chatLines.length, 2);

  result = { status: 'ok', effects: 'confirmed', vitalOutcome: 'escaped' };
  await core.runReflex({ id: 'mc.move', args: { to: pos(1), route: 'safe' }, hazard: 'drowning', safeOnly: true, epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration, tier: AUTONOMY_TIERS.VITAL_ESCAPE });
  assert.match(body.chatLines.at(-1), /喘.*气/);
  tick(); core.ownerChat.handleMilestone({ playbook: 'gather', phase: 'verified', episode: 'ep-1' }); await flush();
  assert.match(body.chatLines.at(-1), /齐啦|到数啦/);
  tick(); core.ownerChat.handleMilestone({ phase: 'verified', fact: { key: 'item', value: 'diamond' }, episode: 'ep-2' }); await flush();
  assert.match(body.chatLines.at(-1), /钻石/);

  // Verified gift vs pickup: bound offer + self-collect + slot gain required to thank; quantity/collector mismatch falls back to pickup.
  const { core: gCore, body: gBody, tick: gTick } = await companion(t);
  const pkt = (type, fields) => gBody.emit('drop', { type, epoch: gCore.epoch, ...fields });
  const spawn = (id, item, count = 1) => pkt('spawn', { drop: { id, item, count, pos: pos(2), spawnSeq: id } });
  const collect = (id, item, self = true, count = 1) => pkt('collect', { entityId: id, self, item, count, inventorySeq: gBody.invSeq });
  const gain = (item, count = 1) => { gBody.inventory[item] = (gBody.inventory[item] ?? 0) + count; gBody.emit('serverInventory', { epoch: gCore.epoch, seq: ++gBody.invSeq }); };

  gBody.playerChat('Alex', '给你丢了2个钻石。');
  gTick(650); spawn(10, 'diamond', 2); collect(10, 'diamond', true, 2); await flush();
  assert.deepEqual(gBody.chatLines, []);
  gain('diamond', 2); await flush(); assert.match(gBody.chatLines[0], /谢谢.*钻石/);

  gTick(); gBody.playerChat('Steve', '给你丢了1个绿宝石。');
  spawn(11, 'emerald'); gain('emerald'); collect(11, 'emerald'); await flush();
  assert.match(gBody.chatLines.at(-1), /捡到.*绿宝石/);

  gTick(); gBody.playerChat('Alex', '我丢了1个盾牌给你。');
  gTick(650); spawn(12, 'shield'); collect(12, 'shield', false); gain('shield'); await flush();
  assert.equal(gBody.chatLines.length, 2);
  spawn(20, 'shield'); collect(20, 'shield'); gain('shield'); await flush();
  const pickupLine = gBody.chatLines.at(-1);
  assert.match(pickupLine, /捡到.*盾牌|盾牌.*捡到/);

  gTick(); gBody.playerChat('Alex', '给你丢了1个盾牌。');
  gTick(650); spawn(13, 'shield'); collect(13, 'shield', true, 2); gain('shield', 2); await flush();
  assert.match(gBody.chatLines.at(-1), /捡到.*盾牌|盾牌.*捡到/);
  assert.doesNotMatch(gBody.chatLines.at(-1), /谢谢|你给|你说/);
  assert.notEqual(gBody.chatLines.at(-1), pickupLine);
});

test('tactical sightings, body tactical frame transitions, raycast visibility, fact priority, and ambient opt-out', async (t) => {
  const { core, body, tick, environment } = await companion(t);
  const ore = pos(3, 65), cover = pos(1, 65);
  body.setBlock(ore, 'diamond_ore'); body.setBlock(cover, 'stone');

  const find = async (id, kind, name) => {
    const args = { kind, name, radius: 8 };
    const rec = await core.call('run_script', { request_id: id, code: `return await mc.find(${JSON.stringify(args)});` });
    core.ownerChat.handleObservation('mc.find', args, rec.returned); await flush();
  };
  await find('covered', 'blocks', 'diamond_ore'); assert.deepEqual(body.chatLines, []);
  body.setBlock(cover, 'air'); environment({ type: 'biome', biome: 'plains', pos: pos(0) });
  await find('seen', 'blocks', 'diamond_ore');
  assert.match(body.chatLines[0], /钻石矿/); assert.doesNotMatch(body.chatLines[0], /(?:挖|捡|拿)到(?:了|手)/);
  tick(); await find('same-vein', 'blocks', 'diamond_ore');
  body.entities.push({ id: 40, name: 'cow', type: 'animal', category: 'passive', pos: pos(3, 64, 2), height: 1.4 });
  await find('cow', 'entities', 'cow');
  for (let i = 0; i < 20; i++) { core.ownerChat.handleObservation('mc.find', { kind: 'blocks' }, [{ block: 'stone', pos: pos(3, 65, 1) }, { block: 'iron_ore', pos: ore }]); await flush(); }
  assert.equal(body.chatLines.length, 1);
  tick(); environment({ type: 'biome', biome: 'cherry_grove', pos: pos(20) }); await flush();
  assert.match(body.chatLines.at(-1), /樱花林/);

  // Tactical transitions: visible-only, never interrupt reflex or replay missed cue, silent respected.
  const tr = (p, n) => core.ownerChat.handleTacticalTransition(p, n);
  const debris = (state) => ({ targets: [{ block: 'ancient_debris', pos: pos(9, 65), state }] });
  const creeper = (id, state = 'visible', fusing = true) => ({ threats: { visibleFusingCreeper: { id, state, fusing } } });
  const beforeTr = body.chatLines.length;
  tr(null, debris('indexed')); tr(debris('indexed'), debris('exposed')); tr(creeper(20, 'occluded'), creeper(20, 'visible', false)); await flush();
  const lease = core.arbiter.acquire('reflex', core.epoch, AUTONOMY_TIERS.VITAL_ESCAPE, { action: 'mc.move' });
  tr(creeper(20, 'visible', false), creeper(20)); await flush();
  core.arbiter.release(lease); tr(creeper(20), creeper(20)); await flush();
  assert.equal(body.chatLines.length, beforeTr);
  tick(); tr(creeper(20), creeper(21)); await flush();
  assert.match(body.chatLines.at(-1), /苦力怕.*(?:冒火花|引信)/);
  tick(); tr(null, { ...debris('visible'), silent: true }); await flush();
  assert.equal(body.chatLines.length, beforeTr + 1);
  tr(null, { targets: [{ block: 'ancient_debris', pos: pos(25, 65), state: 'visible' }] }); await flush();
  assert.match(body.chatLines.at(-1), /远古残骸/);

  // Body tacticalFrame transition flows through DaemonCore; hook exception logs warning without masking RPC.
  const { core: fCore, body: fBody } = await companion(t);
  fBody.setBlock(ore, 'diamond_ore'); fBody.setBlock(cover, 'stone');
  const origExec = fBody.execute.bind(fBody);
  fBody.execute = (...a) => { fBody.setBlock(cover, 'air'); return origExec(...a); };
  assert.equal((await fCore.call('run_script', { request_id: 'frame-tr', code: 'return mc.observe({what:"state"});' })).state, 'ok');
  assert.match(fBody.chatLines[0], /钻石矿/);
  const hookErr = new Error('tactical boom');
  fCore.ownerChat.handleTacticalTransition = () => { throw hookErr; };
  let rev = 1; fBody.tacticalFrame = () => ({ epoch: fCore.epoch, dimension: fBody.dimension(), rev }); fBody.execute = () => { rev++; return { health: 20 }; };
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal((await fCore.call('run_script', { request_id: 'hook-warn', code: 'return mc.observe({what:"state"});' })).state, 'ok');
  assert.deepEqual(warn.mock.calls.map((c) => c.arguments), [['Owner chat tactical transition failed:', hookErr]]);

  // Fact priority (owner > combat > weather), expiry, dusk/night single episode, owner_near wave, ambientChat: false opt-out.
  const { core: pCore, body: pBody, tick: pTick, environment: pEnv } = await companion(t, { profileMeta: new Map([['local', { name: 'local', ambientChat: true }]]) });
  pEnv({ type: 'weather', weather: 'rain', prev: 'clear' });
  pCore.ownerChat.handlePostCombat({ target: 'zombie', killed: true, killCredit: 'self', episode: 1 }); await flush();
  assert.match(pBody.chatLines[0], /僵尸/);
  pTick(18_000); pEnv({ type: 'weather', weather: 'thunder', prev: 'clear' }); pBody.playerChat('Alex', '在吗？'); await flush();
  assert.match(pBody.chatLines[1], /在呢/);
  pTick(); pEnv({ type: 'dayPhase', dayPhase: 'dusk', prev: 'day' }); pTick(3000); await flush();
  pEnv({ type: 'dayPhase', dayPhase: 'night', prev: 'dusk' }); await flush();
  assert.equal(pBody.chatLines.length, 2);
  pEnv({ type: 'owner_near', player: 'Alex', entityId: 5, awayMs: 70_000 }); await flush();
  assert.ok(pBody.chatLines.length === 3 && pBody.expressions.some((e) => e.kind === 'wave' && e.entityId === 5));
  pCore.profileMeta.get('local').ambientChat = false; pTick(); pEnv({ type: 'weather', weather: 'clear', prev: 'thunder' }); await flush();
  assert.equal(pBody.chatLines.length, 3);
});

test('600ms wire floor vs 18s ambient cooldown, playbook lane isolation, and micro-expression safety', async (t) => {
  const { core, body, tick, environment } = await companion(t, { ownerAckCooldownMs: 2100 });
  const { ownerChat } = core;
  const sight = (id) => ({ threats: { visibleFusingCreeper: { id, fusing: true, state: 'visible' } } });
  const scriptSay = (request_id) => core.call('run_script', { request_id, code: "return mc.say({text:'手上有准信了。'});" });

  ownerChat.handleTacticalTransition(null, sight(1)); await flush();
  assert.match(body.chatLines[0], /苦力怕/);

  tick(599);
  assert.equal(ownerChat.canSpeak({ lane: 'playbook' }), false);
  assert.equal((await scriptSay('too-soon')).returned.reason, 'rate_limited');
  tick(1);
  assert.deepEqual([ownerChat.canNarrate(), ownerChat.canSpeak({ lane: 'playbook' }), ownerChat.canSpeak({ lane: 'playbook', silent: true })], [false, true, false]);
  assert.equal(ownerChat.prepareOwnerQuery({ name: 'Alex', text: '在吗？' }, { epoch: core.epoch }).local_acked, true);

  tick(600);
  assert.equal(ownerChat.canSpeak({ lane: 'owner' }), false);
  assert.equal((await scriptSay('playbook-ok')).returned.sent, true);

  tick(16_700);
  environment({ type: 'weather', weather: 'rain', prev: 'clear' });
  core.commandPolicy.dispatchPlainChat('这一步有准信啦。', (line) => body.chat(line));
  ownerChat.recordSpeech({ lane: 'playbook' }); await flush();
  assert.equal(body.chatLines.at(-1), '这一步有准信啦。');
  tick(600);
  assert.equal(ownerChat.canNarrate(), true);
  assert.deepEqual(await core.call('say', { text: 'Manual reply', request_id: 'man-1' }), { sent: true });
  await assert.rejects(core.call('say', { text: 'Too fast', request_id: 'man-2' }), { code: E.LIMIT_EXCEEDED });
  tick(600); ownerChat.handleTacticalTransition(sight(1), sight(2)); await flush();
  assert.match(body.chatLines.at(-1), /苦力怕/);

  tick(600);
  const muted = await core.call('run_script', { request_id: 'silent-step', pipeline: { op: 'start', silent: true, steps: [{ id: 's', code: 'return await mc.say({text:"quiet"});', expect: { block: 'air', pos: pos(0) } }] } });
  assert.equal(muted.returned.reason, 'silent');

  const { core: eCore, body: eBody, environment: eEnv, tick: eTick } = await companion(t);
  for (const [action, tier] of [['mc.dig', AUTONOMY_TIERS.COGNITIVE_TASK], ['mc.attack', AUTONOMY_TIERS.COMBAT_DEFENSE]]) {
    const lease = eCore.arbiter.acquire('busy', eCore.epoch, tier, { action }), facing = [eBody.yaw, eBody.pitch];
    eBody.playerChat('Alex', '你在哪？'); eTick(); eEnv({ type: 'owner_near', player: 'Alex', entityId: 5, awayMs: 90_000 });
    assert.deepEqual([eCore.ownerChat.triggerMicroExpression('nod'), eCore.ownerChat.triggerMicroExpression('invalid')], [false, false]);
    await flush();
    assert.deepEqual([eBody.expressions, [eBody.yaw, eBody.pitch], eCore.arbiter.lease], [[], facing, lease]);
    eCore.arbiter.release(lease); eTick();
  }
  eBody.playerChat('Alex', '在吗？');
  assert.equal(eBody.expressions.at(-1).kind, 'turn');
});

test('multiplayer social chat trust tiers, bounded dedup buffer, commitment verification, and epoch reset', async (t) => {
  const store = new MemoryStore({ dir: makeTempDir(t, 'gemini-ovo-social-') });
  let now = 50_000, invSeq = 1, ironCount = 8;
  const chat = new OwnerChatController({
    getBody: () => ({
      chat: () => {},
      slotSnapshot: () => ({ stale: false, epoch: 1, inventorySeq: invSeq, slots: Array.from({ length: 46 }, (_, i) => (i === 9 && ironCount > 0 ? { name: 'iron_ingot', count: ironCount } : null)) }),
      snapshot: () => ({ nearby: [] }),
    }),
    getState: () => C.READY, getEpoch: () => 1, getProfileMeta: () => ({ username: 'GeminiOVO' }),
    getMemoryStore: () => store, getWorldKey: () => 'coop', ambientChat: true, clock: () => now,
  });
  chat.handleInventory();

  const s1 = chat.handleSocialChat({ name: 'RandomGuy', text: '给我 4 个铁锭' }, { role: 'stranger', onlinePlayers: 2 });
  assert.deepEqual([s1.decision, s1.commitment, s1.sent], ['decline_stranger', null, true]);
  assert.equal(chat.handleSocialChat({ name: 'RandomGuy', text: '给我 4 个铁锭' }, { role: 'stranger', onlinePlayers: 2 }).deduplicated, true);
  now += 25_000;
  assert.equal(chat.handleSocialChat({ name: 'RandomGuy', text: '嗨 GeminiOVO' }, { role: 'stranger', onlinePlayers: 3 }).decision, 'friendly_chat');
  now += 25_000;
  const sGroup = chat.handleSocialChat({ name: 'Alice', text: '今天天气不错啊大家' }, { role: 'friend', channel: 'public', onlinePlayers: 5 });
  assert.deepEqual([sGroup.decision, sGroup.sent], ['observe_only', false]);
  now += 25_000;
  const sFriend = chat.handleSocialChat({ name: 'Alice', text: '帮我带点 4 个铁锭' }, { role: 'friend', channel: 'whisper', onlinePlayers: 5 });
  assert.deepEqual([sFriend.decision, sFriend.commitment, sFriend.commitmentRequest?.item, sFriend.commitmentRequest?.count, store.listCommitments('coop').length], ['commitment_requested', null, 'iron_ingot', 4, 0]);
  now += 25_000;
  const sOwner = chat.handleSocialChat({ name: 'Boss', text: '给我 2 个面包' }, { role: 'owner', onlinePlayers: 2 });
  assert.ok(sOwner.decision === 'commitment_recorded' && sOwner.commitment?.id);

  // Unrelated inventory drop & passive container snapshots never fulfill commitments.
  store.addCommitment('coop', { player: 'Alice', role: 'friend', kind: 'deliver', item: 'iron_ingot', count: 4, targetPos: pos(1, 64, 1), dimension: 'overworld' });
  store.addCommitment('coop', { player: 'Alice', role: 'friend', kind: 'deliver', item: 'iron_ingot', count: 4, targetPos: pos(1, 64, 1), dimension: 'overworld' });
  now += 5000; invSeq++; ironCount = 2; chat.handleInventory();
  chat.verifyCommitmentsFromContainerSnapshot({ containerKey: 'overworld|1,64,1', items: [{ name: 'iron_ingot', count: 0 }] }, now);
  chat.verifyCommitmentsFromContainerSnapshot({ containerKey: 'overworld|1,64,1', items: [{ name: 'iron_ingot', count: 10 }] }, now + 100);
  assert.equal(store.listCommitments('coop', { player: 'Alice', status: 'open' }).length, 2);

  // Confirmed drop consumes count and fulfills only ONE matching commitment; wrong player rejected.
  assert.equal(chat.verifyCommitmentsFromDropReceipt({ toPlayer: 'Bob', item: 'iron_ingot', count: 4, status: 'ok', effects: FX.CONFIRMED }, now).length, 0);
  const okDrop = chat.verifyCommitmentsFromDropReceipt({ toPlayer: 'Alice', item: 'iron_ingot', count: 4, status: 'ok', effects: FX.CONFIRMED }, now + 200);
  assert.equal(okDrop.length, 1);
  assert.deepEqual(okDrop[0].evidence?.inventory_delta, { iron_ingot: -4 });
  assert.equal(store.listCommitments('coop', { player: 'Alice', status: 'open' }).length, 1);

  // Designated chest confirmed write fulfills matching commitment; rejects wrong coords & cross-dimension coords; confirmed snapshot diff works.
  store.addCommitment('coop', { player: 'Bob', role: 'friend', kind: 'deliver', item: 'coal', count: 6, targetPos: pos(5, 64, 5), dimension: 'overworld' });
  assert.equal(chat.verifyCommitmentsFromContainerReceipt({ containerKey: 'the_nether|5,64,5', pos: pos(5, 64, 5), dimension: 'the_nether', deltaByItem: { coal: 6 }, confirmedWrite: true }, now).length, 0);
  assert.equal(chat.verifyCommitmentsFromContainerReceipt({ containerKey: 'overworld|9,64,9', pos: pos(9, 64, 9), deltaByItem: { coal: 6 }, confirmedWrite: true }, now).length, 0);
  const okChest = chat.verifyCommitmentsFromContainerReceipt({ containerKey: 'overworld|5,64,5', pos: pos(5, 64, 5), deltaByItem: { coal: 6 }, confirmedWrite: true }, now + 300);
  assert.deepEqual([okChest.length, okChest[0].evidence?.container_delta], [1, { coal: 6 }]);
  chat.verifyCommitmentsFromContainerSnapshot({ containerKey: 'overworld|1,64,1', items: [{ name: 'iron_ingot', count: 1 }] }, now + 400);
  assert.equal(chat.verifyCommitmentsFromContainerSnapshot({ containerKey: 'overworld|1,64,1', items: [{ name: 'iron_ingot', count: 5 }], confirmedWrite: true }, now + 500).length, 1);

  for (let i = 0; i < 12; i++) { now += 100; chat.handleSocialChat({ name: `Player${i}`, text: `hello ${i}` }, { role: 'stranger', onlinePlayers: 5, allowReply: false }); }
  assert.equal(chat.getSocialBuffer().length, 8);
  chat.deferredSpawnAcks.set(1, { seq: 1 });
  chat.resetForEpoch();
  assert.equal(chat.deferredSpawnAcks.size, 0);
});
