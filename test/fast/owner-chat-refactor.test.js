import test from 'node:test';
import assert from 'node:assert/strict';
import { OwnerChatController, classifyOwnerOrder, isOwnerDirectiveOrCorrection } from '../../dist/daemon/owner-chat.js';
import { CONNECTION_STATES as C, ERROR_CODES } from '../../dist/contracts/index.js';

test('task replacements and explicit stops are distinct from chatter and questions',()=>{
  for (const line of ['别挖了，先回家','先快速去捡掉落物','改去挖钻石','先别弄这批，去整理一下箱子','please pick up the drops']) {
    assert.equal(isOwnerDirectiveOrCorrection(line),true,line);
  }
  for (const line of ['快点啊','怎么又在绕圈圈','什么情况','怎么老是卡这个预算','你好','找到没','回来了吗','go home?']) {
    assert.equal(classifyOwnerOrder(line),null,line);
  }
  for (const line of ['停手','先停一下过来','别挖了','别挖了，先回家，停手']) {
    assert.equal(classifyOwnerOrder(line),'stop',line);
    assert.equal(isOwnerDirectiveOrCorrection(line),false,line);
  }
});

function makeController(overrides = {}) {
  let now = 10_000;
  let snap = overrides.snap ?? {
    pos: { x: 92.5, y: 64, z: 16.5 },
    dimension: 'overworld',
    health: 20,
    food: 18,
    emptySlots: 28,
    inventory: { wheat_seeds: 27, sugar_cane: 4 },
    equipment: { hand: 'stone_hoe', offhand: null },
    nearby: [],
    inWater: false,
    breathState: 'stable',
    activeReflex: null,
  };
  let activeJob = overrides.activeJob ?? null;
  let lastIssue = overrides.lastIssue ?? null;
  let halted = overrides.halted ?? false;
  let containers = [];
  const chats = [];
  const ackCalls = [];
  const metrics = [];

  const controller = new OwnerChatController({
    getBody: () => ({
      snapshot: () => snap,
      dimension: () => snap.dimension,
      chat: (line) => { chats.push(line); },
      nearbyEntities: () => [],
      knownContainers: () => containers,
    }),
    getEvents: () => ({
      markQueryLocalAcked: (seq, safeText, opts = {}) => {
        ackCalls.push({ seq, safeText, answered: Boolean(opts.answered) });
        return true;
      },
      clearQueryLocalAcked: () => {},
      isQueryLocalAcked: () => false,
    }),
    getStopLatch: () => ({ halted }),
    getArbiter: () => ({ lease: null }),
    getActiveJob: () => activeJob,
    getState: () => C.READY,
    getEpoch: () => 1,
    getLastIssue: () => lastIssue,
    getMetrics: () => ({ recordCompanionChat: (m) => metrics.push(m) }),
    ownerAckCooldownMs: 0,
    clock: () => now,
  });

  return {
    controller,
    chats,
    ackCalls,
    metrics,
    setSnap: (next) => { snap = { ...snap, ...next }; },
    setActiveJob: (next) => { activeJob = next; },
    setLastIssue: (next) => { lastIssue = next; },
    setHalted: (next) => { halted = next; },
    setContainers: (next) => { containers = next; },
    advance: (ms) => { now += ms; },
  };
}

test('Tier-1 answers activity and inventory with verified facts and reads fresh coordinates after spawn', async () => {
  const h = makeController({
    lastIssue: { reason: 'BAD_ARGUMENT', at: 9500 },
  });
  const rawCodeRe = new RegExp(`\\b(?:${Object.values(ERROR_CODES).join('|')})\\b|out_of_reach|unconfirmed_effect`);

  // 1. "你在干啥？" while recovering from water classifies as Tier-1 activity and sets answered: true.
  h.setSnap({ inWater: false, breathState: 'recovering', activeReflex: null });
  const prep1 = h.controller.prepareOwnerQuery({ name: 'Alex', text: '你在干啥？' }, { epoch: 1 });
  assert.equal(prep1.local_acked, true);
  assert.equal(prep1.answered, true);
  assert.match(prep1.local_ack_text, /喘过气/);
  assert.doesNotMatch(prep1.local_ack_text, rawCodeRe);
  h.controller.afterQueryAppended({ seq: 1 }, { name: 'Alex', text: '你在干啥？' }, prep1);

  // 2. Active drowning reflex & drowning hazard are explained in plain Chinese.
  h.advance(600);
  h.setSnap({ inWater: true, breathState: 'danger', activeReflex: { tier: 20, action: 'mc.move', hazard: 'drowning' } });
  const prepDanger = h.controller.prepareOwnerQuery({ name: 'Alex', text: '在干嘛' }, { epoch: 1 });
  assert.equal(prepDanger.answered, true);
  assert.match(prepDanger.local_ack_text, /水|喘气|躲/);
  assert.doesNotMatch(prepDanger.local_ack_text, rawCodeRe);

  // 3. Seed & missing-seed queries match Tier-1 inventory with exact Chinese count.
  h.advance(600);
  h.setSnap({ inWater: false, breathState: 'stable', activeReflex: null });
  const prepSeeds = h.controller.prepareOwnerQuery({ name: 'Alex', text: '包里有小麦种子吗？' }, { epoch: 1 });
  assert.equal(prepSeeds.answered, true);
  assert.match(prepSeeds.local_ack_text, /小麦种子 27个/);

  h.setSnap({ inventory: { stick: 4 } });
  h.advance(600);
  const prepMissingSeeds = h.controller.prepareOwnerQuery({ name: 'Alex', text: '包里有小麦种子吗？' }, { epoch: 1 });
  assert.equal(prepMissingSeeds.answered, true);
  assert.match(prepMissingSeeds.local_ack_text, /没有小麦种子/);

  h.advance(600);
  const prepGenericSeeds = h.controller.prepareOwnerQuery({ name: 'Alex', text: '种子够了吗？' }, { epoch: 1 });
  assert.equal(prepGenericSeeds.answered, true);
  assert.match(prepGenericSeeds.local_ack_text, /没有种子/);

  // 4. "找到没" when idle preserves /空闲/ compatibility, while non-factual messages defer cleanly without delayed boilerplate.
  const idleFound = h.controller.buildTier1Reply('activity', '找到没');
  assert.match(idleFound, /空闲/);
  assert.doesNotMatch(idleFound, rawCodeRe);

  const chatsBeforeDirectives = h.chats.length;
  const prepDefer = h.controller.prepareOwnerQuery({ name: 'Alex', text: '快点挖啊' }, { epoch: 1 });
  assert.equal(prepDefer.local_acked, false);
  assert.equal(prepDefer.answered, false);
  h.controller.afterQueryAppended({ seq: 5 }, { name: 'Alex', text: '快点挖啊' }, prepDefer);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.ackCalls.find((c) => c.seq === 5), undefined, 'non-factual query must not emit delayed Tier-2 boilerplate');
  assert.equal(h.chats.length, chatsBeforeDirectives);

  // 5. Stop phrase returns answered: false, local_acked: false, kind: 'stop'.
  const prepStop = h.controller.prepareOwnerQuery({ name: 'Alex', text: '别做了停下' }, { epoch: 1 });
  assert.equal(prepStop.kind, 'stop');
  assert.equal(prepStop.local_acked, false);
  assert.equal(prepStop.answered, false);

  // 6. Missing snapshot facts NEVER falsely mark answered: true, and spawn flush renders fresh READY position.
  const noSnap = makeController({
    snap: {
      pos: null,
      dimension: 'overworld',
      health: null,
      food: null,
      inventory: null,
      equipment: null,
      nearby: [],
    },
  });
  const missingVitals = noSnap.controller.prepareOwnerQuery({ name: 'Alex', text: '血量多少？' }, { epoch: 1 });
  assert.equal(missingVitals.local_acked, false);
  assert.equal(missingVitals.answered, false);
  assert.deepEqual(noSnap.chats, [], 'missing vitals must not emit a fallback line');

  const spawnPrep = noSnap.controller.prepareOwnerQuery({ name: 'Alex', text: '你在哪？' }, { epoch: 1, isSpawning: true });
  assert.equal(spawnPrep.kind, 'tier1_deferred_spawn');
  noSnap.controller.afterQueryAppended({ seq: 9 }, { name: 'Alex', text: '你在哪？' }, spawnPrep);
  noSnap.setSnap({ pos: { x: 12, y: 65, z: -4 }, health: 20, food: 20 });
  noSnap.controller.flushDeferredSpawnAcks();
  assert.match(noSnap.chats.at(-1), /\(12, 65, -4\)/, 'Spawn flush must render fresh READY coordinates');
  assert.equal(noSnap.ackCalls.find((c) => c.seq === 9)?.answered, true);
});

test('container facts answer from inspected memory while motives, methods and corrections defer', async () => {
  const h = makeController();
  const query = text => h.controller.prepareOwnerQuery({ name: 'Alex', text }, { epoch: 1 });
  const chest = { pos: { x: 3, y: 64, z: 1 }, items: [{ name: 'iron_ingot', count: 12 }, { name: 'raw_iron', count: 3 }] };
  for (const containers of [[], [chest]]) {
    h.setContainers(containers);
    for (const text of ['放箱子做什么', '放箱子做啥', '为什么放箱子', '怎么往箱子里放铁？',
      '不是箱子里有铁吗？', '箱子里还有多少铁？拿给我。', '把铁放箱子里']) {
      assert.equal(h.controller.classifyTier1(text), null, text);
      const prep = query(text);
      assert.equal(prep.kind, 'defer_to_brain', text);
      assert.equal(prep.local_acked, false, text);
      h.controller.afterQueryAppended({ seq: 1 }, { name: 'Alex', text }, prep);
    }
  }
  await new Promise(setImmediate);
  assert.deepEqual(h.chats, []);
  assert.deepEqual(h.ackCalls, []);
  assert.equal(h.controller.classifyTier1('你在干啥？'), 'activity');
  assert.equal(h.controller.classifyTier1('在干嘛呢？'), 'activity');
  const amount = query('箱子里还有多少铁？');
  assert.equal(amount.answered, true);
  assert.match(amount.local_ack_text, /上次.*铁锭 12个/);
  assert.match(amount.local_ack_text, /15 个/);
  h.advance(600);
  const ingots = query('箱子里还有多少铁锭？');
  assert.match(ingots.local_ack_text, /铁锭 12个/);
  assert.doesNotMatch(ingots.local_ack_text, /粗铁/);
  h.advance(600);
  assert.match(query('铁放在哪个箱子？').local_ack_text, /\(3, 64, 1\)/);
  h.advance(600);
  assert.match(query('箱子在哪儿？').local_ack_text, /\(3, 64, 1\)/);
});

test('uninspected chests stay pending at READY and after spawn; an inspected empty chest answers', () => {
  const h = makeController();
  const msg = { name: 'Alex', text: '箱子里有啥？' };
  assert.deepEqual(h.controller.buildTier1Outcome('containers', msg.text), { text: null, answered: false });
  assert.equal(h.controller.prepareOwnerQuery(msg, { epoch: 1 }).local_acked, false);
  const spawn = h.controller.prepareOwnerQuery(msg, { epoch: 1, isSpawning: true });
  assert.equal(spawn.kind, 'tier1_deferred_spawn');
  h.controller.afterQueryAppended({ seq: 1 }, msg, spawn);
  h.controller.flushDeferredSpawnAcks();
  assert.deepEqual(h.chats, []);
  assert.deepEqual(h.ackCalls, []);

  const next = h.controller.prepareOwnerQuery(msg, { epoch: 1, isSpawning: true });
  h.controller.afterQueryAppended({ seq: 2 }, msg, next);
  h.setContainers([{ pos: { x: 3, y: 64, z: 1 }, items: [] }]);
  h.controller.flushDeferredSpawnAcks();
  assert.match(h.chats[0], /上次.*空/);
  assert.deepEqual(h.ackCalls.map(({ seq, answered }) => [seq, answered]), [[2, true]]);
});

test('Batch1 RED/GREEN: non-factual owner messages emit zero 3s boilerplate and mission-quota Tier-1 only answers proven active targets', async () => {
  let missionProgress = {
    playbook: 'gather',
    item: 'wheat_seeds',
    target: 20,
    confirmed: 6,
    remaining: 14,
  };
  let now = 20_000;
  const chats = [];
  const ackCalls = [];
  const controller = new OwnerChatController({
    getBody: () => ({
      snapshot: () => ({
        pos: { x: 67, y: 64, z: -113 },
        dimension: 'overworld',
        health: 20,
        food: 18,
        emptySlots: 24,
        inventory: { wheat_seeds: 6 },
        equipment: { hand: 'stone_hoe', offhand: null },
        nearby: [],
      }),
      dimension: () => 'overworld',
      chat: (line) => { chats.push(line); },
      nearbyEntities: () => [],
    }),
    getEvents: () => ({
      markQueryLocalAcked: (seq, safeText, opts = {}) => {
        ackCalls.push({ seq, safeText, answered: Boolean(opts.answered) });
        return true;
      },
      clearQueryLocalAcked: () => {},
      isQueryLocalAcked: () => false,
    }),
    getStopLatch: () => ({ halted: false }),
    getArbiter: () => ({ lease: null }),
    getActiveJob: () => ({ inputSummary: { mode: 'playbook', playbook: 'gather' } }),
    getActiveMissionProgress: () => missionProgress,
    getState: () => C.READY,
    getEpoch: () => 1,
    ownerAckCooldownMs: 0,
    clock: () => now,
  });

  // 1. Non-factual queries never locally ack and never trigger delayed boilerplate acks.
  for (const [idx, text] of ['不是种地吗你怎么又在矿洞里？？？', '你做个船不就行了', '遇到怪你直接上去打啊退什么'].entries()) {
    const prep = controller.prepareOwnerQuery({ name: 'ZSHqwert', text }, { epoch: 1 });
    assert.equal(prep.local_acked, false, text);
    assert.equal(prep.answered, false, text);
    controller.afterQueryAppended({ seq: 10 + idx }, { name: 'ZSHqwert', text }, prep);
  }
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(chats.length, 0, `expected zero Tier-2 boilerplate lines, got: ${JSON.stringify(chats)}`);
  assert.equal(ackCalls.length, 0);

  // 2. Mission quota question with active host target answers factually with target/confirmed/remaining.
  const quotaPrep = controller.prepareOwnerQuery({ name: 'ZSHqwert', text: '你到底要弄多少种子？' }, { epoch: 1 });
  assert.equal(quotaPrep.local_acked, true);
  assert.equal(quotaPrep.answered, true);
  assert.match(quotaPrep.local_ack_text, /20/);
  assert.match(quotaPrep.local_ack_text, /6/);
  assert.match(quotaPrep.local_ack_text, /14/);

  missionProgress = { item: 'diamond', target: 32, confirmed: 32, remaining: 0 };
  now += 600;
  const quotaMet = controller.prepareOwnerQuery({ name: 'ZSHqwert', text: '还差多少钻石？' }, { epoch: 1 });
  assert.equal(quotaMet.answered, true);
  assert.match(quotaMet.local_ack_text, /32.*齐啦/);

  // 3. Without active mission target, quota question must defer to brain rather than inventing a quota from bag count.
  missionProgress = null;
  chats.length = 0;
  const noQuotaPrep = controller.prepareOwnerQuery({ name: 'ZSHqwert', text: '你到底要弄多少种子？' }, { epoch: 1 });
  assert.equal(noQuotaPrep.local_acked, false);
  assert.equal(noQuotaPrep.answered, false);
  controller.afterQueryAppended({ seq: 20 }, { name: 'ZSHqwert', text: '你到底要弄多少种子？' }, noQuotaPrep);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(chats.length, 0);
});
