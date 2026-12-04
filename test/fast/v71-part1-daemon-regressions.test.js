import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DaemonCore } from '../../dist/daemon/daemon-core.js';
import { MemoryStore } from '../../dist/daemon/memory-store.js';
import { OwnerChatController } from '../../dist/daemon/owner-chat.js';
import { MissionSupervisor } from '../../dist/daemon/mission-supervisor.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { OwnerRegistry } from '../../dist/policy/index.js';
import { ERROR_CODES as E, EFFECT_CERTAINTY as FX, CONNECTION_STATES as C } from '../../dist/contracts/index.js';

async function withTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-ovo-v71-p1-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeControlledRunner() {
  const launched = [];
  const runner = {
    start(code) {
      const d = Promise.withResolvers();
      const rec = { code, deferred: d, stopped: false, softYielded: false };
      launched.push(rec);
      return {
        done: d.promise,
        stop() {
          rec.stopped = true;
          d.resolve({ state: 'stopped', effects: FX.CONFIRMED });
        },
        softYield() {
          rec.softYielded = true;
          d.resolve({ state: 'stopped', effects: FX.CONFIRMED, reason: 'owner_query_yield' });
        },
      };
    },
  };
  return { runner, launched };
}

test('V7.1 #7a: status() before connect() does not poison MemoryStore cache or wipe disk memory, and pre-load writes merge safely', async (t) => {
  const dir = await withTempDir(t);
  const seed = new MemoryStore({ dir });
  await seed.load({ worldKey: 'local', profile: 'local' });
  seed.markLandmark({ worldKey: 'local', id: 'home', kind: 'home', label: '基地', pos: { x: 100, y: 64, z: -50 }, dimension: 'overworld' });
  seed.remember({ worldKey: 'local', profile: 'local', scope: 'world', id: 'disk-note', text: '磁盘旧笔记' });
  seed.setProject('local', { rev: 2, intent: '挖钻石', reason: '做附魔台', milestones: [], wait: null, updatedAt: 100 });
  seed.remember({ worldKey: 'local', profile: 'local', scope: 'character', id: 'disk-lesson', text: '带水桶' });
  await seed.flush();

  // Restart simulation: status() called BEFORE connect()
  const storeAfterRestart = new MemoryStore({ dir });
  const core = new DaemonCore({ body: new FakeBodyAdapter(), memoryStore: storeAfterRestart, syncWaitMs: 5 });
  t.after(() => core.close());

  const preStatus = await core.call('status', {});
  assert.equal(preStatus.state, C.OFFLINE);
  assert.equal(storeAfterRestart.getProject('local'), null);
  assert.equal(storeAfterRestart.getHome('local'), null);

  await core.call('connect', { profile: 'local' });
  const loaded = storeAfterRestart.worldGet({ worldKey: 'local' });
  assert.deepEqual(loaded.home && { x: loaded.home.x, y: loaded.home.y, z: loaded.home.z }, { x: 100, y: 64, z: -50 });
  assert.ok(loaded.notes.some((n) => n.id === 'disk-note'), 'disk note must survive status()-before-connect()');
  assert.equal(loaded.project?.intent, '挖钻石', 'disk project must survive status()-before-connect()');
  assert.ok(storeAfterRestart.recall({ worldKey: 'local', profile: 'local' }).character.lessons.some((l) => l.id === 'disk-lesson'));

  // Pre-load in-memory write must merge with disk state instead of overwriting disk with empty shell
  const racingStore = new MemoryStore({ dir });
  racingStore.remember({ worldKey: 'local', profile: 'local', scope: 'world', id: 'pre-load-note', text: '启动竞态写入' });
  await racingStore.loadWorld('local');
  await racingStore.flush();

  const verifyStore = new MemoryStore({ dir });
  await verifyStore.load({ worldKey: 'local', profile: 'local' });
  const merged = verifyStore.worldGet({ worldKey: 'local' });
  assert.deepEqual(merged.home && { x: merged.home.x, y: merged.home.y, z: merged.home.z }, { x: 100, y: 64, z: -50 });
  assert.ok(merged.notes.some((n) => n.id === 'disk-note'), 'disk note must remain after pre-load write merge');
  assert.ok(merged.notes.some((n) => n.id === 'pre-load-note'), 'pre-load note must be preserved after merge');
});

test('V7.1 #7b: MemoryStore.remember() checks world tombstone before mutating character lessons', async (t) => {
  const dir = await withTempDir(t);
  const store = new MemoryStore({ dir });
  await store.load({ worldKey: 'w1', profile: 'p1' });

  store.forget({ worldKey: 'w1', profile: 'p1', id: 'muted-id', scope: 'world' });
  const res = store.remember({
    worldKey: 'w1',
    profile: 'p1',
    scope: 'character',
    id: 'muted-id',
    text: 'should never enter lessons',
    source: 'sync',
  });
  assert.equal(res.skipped, true);
  assert.equal(res.reason, 'tombstoned');
  assert.equal(
    store.getCharacterSync('p1').lessons.some((l) => l.id === 'muted-id'),
    false,
    'tombstoned sync lesson must not be mutated into c.lessons'
  );
  await store.flush();
});

test('V7.1 #8: _hasPendingOwnerDirective respects processedAfter so queue: resume unblocks after owner directive', async (t) => {
  const { runner, launched } = makeControlledRunner();
  const body = new FakeBodyAdapter();
  const core = new DaemonCore({ body, runner, owners: new OwnerRegistry({ owners: ['Alex'] }), syncWaitMs: 5 });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const job0 = await core.call('run_script', { code: 'job-0', request_id: 'r8-0' });
  const job1 = await core.call('run_script', { code: 'job-1', request_id: 'r8-1' });
  assert.equal(job0.state, 'running');
  assert.equal(job1.state, 'queued');

  // Owner sends directive -> pauses queue and soft-yields job-0
  body.playerChat('Alex', '先去挖铁');
  const dirSeq = core.events.seq;
  await core.jobs.get(job0.job_id).done;
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(core.status().queue_paused, true);
  assert.equal(launched.length, 1);

  // Brain acknowledges directive via processed_after (without say reply_to) and resumes queue
  const resumed = await core.call('run_script', {
    request_id: 'r8-resume',
    queue: 'resume',
    processed_after: dirSeq,
  });
  assert.equal(resumed.queue, 'resumed');
  assert.equal(resumed.queue_paused, false, 'queue must not immediately re-pause once processed_after covers directive');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(launched.length, 2, 'queued job-1 must launch after acknowledged resume');
  assert.equal(core._hasPendingOwnerDirective(), false);

  launched[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(job1.job_id).done;
});

test('V7.1 #9: failed async Tier-1 fast-answer is never skipped by attention cursor (idle and interleaved)', async (t) => {
  const body = new FakeBodyAdapter();
  const core = new DaemonCore({ body, owners: new OwnerRegistry({ owners: ['Alex'] }), syncWaitMs: 5 });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // Case A: attention read happens while Tier-1 async chat send is still pending, then send rejects
  const send1 = Promise.withResolvers();
  body.chat = () => send1.promise;
  const cursorBeforeA = core.events.seq;
  body.playerChat('Alex', '在吗？');
  const qSeqA = core.events.seq;
  assert.equal(core.events.rows.at(-1).event.local_answer_pending, true);

  const pageA1 = await core.call('get_events', { after: cursorBeforeA, wait_s: 0, wait_mode: 'attention' });
  assert.equal(pageA1.events.some((e) => e.type === 'query'), false);

  send1.reject(new Error('chat write failed'));
  await new Promise((r) => setTimeout(r, 10));

  const pageA2 = await core.call('get_events', { after: pageA1.next_cursor, wait_s: 0, wait_mode: 'attention' });
  const recoveredA = pageA2.events.find((e) => e.type === 'query' && e.text === '在吗？');
  assert.ok(recoveredA, `failed Tier-1 query seq=${qSeqA} must be visible after next_cursor=${pageA1.next_cursor}`);
  assert.equal(recoveredA.local_answered, false);

  // Case B: an intervening attention event is delivered while Tier-1 send is pending, then send rejects
  const send2 = Promise.withResolvers();
  body.chat = () => send2.promise;
  const cursorBeforeB = core.events.seq;
  body.playerChat('Alex', '血量多少？');
  core.events.append('vital_trapped', { hazard: 'drowning', oxygen: 2 }, { noise: false });

  const pageB1 = await core.call('get_events', { after: cursorBeforeB, wait_s: 0, wait_mode: 'attention' });
  assert.ok(pageB1.events.some((e) => e.type === 'vital_trapped'));

  send2.reject(new Error('chat write failed 2'));
  await new Promise((r) => setTimeout(r, 10));

  const pageB2 = await core.call('get_events', { after: pageB1.next_cursor, wait_s: 0, wait_mode: 'attention' });
  const recoveredB = pageB2.events.find((e) => e.type === 'query' && e.text === '血量多少？');
  assert.ok(recoveredB, 'failed Tier-1 query must still reach brain even after an intervening attention event');
  assert.equal(recoveredB.local_answered, false);

  // Case C: epoch bump while Tier-1 async send is pending clears local_answer_pending so attention cursor is not permanently clamped
  const send3 = Promise.withResolvers();
  body.chat = () => send3.promise;
  const cursorBeforeC = core.events.seq;
  body.playerChat('Alex', '在吗？');
  assert.equal(core.events.rows.at(-1).event.local_answer_pending, true);
  core.bumpEpoch('respawn');
  send3.resolve();
  await new Promise((r) => setTimeout(r, 10));
  const pageC = await core.call('get_events', { after: cursorBeforeC, wait_s: 0, wait_mode: 'attention' });
  const recoveredC = pageC.events.find((e) => e.type === 'query' && e.text === '在吗？');
  assert.ok(recoveredC, 'epoch change while Tier-1 send pending must release query to brain instead of clamping cursor forever');
  assert.equal(recoveredC.local_answer_pending, undefined);
});

test('V7.1 #10a: synchronous throw inside _launchQueuedEntry does not lock active foreground or leak lease', async (t) => {
  const { runner, launched } = makeControlledRunner();
  const core = new DaemonCore({ body: new FakeBodyAdapter(), runner, syncWaitMs: 5 });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const job0 = await core.call('run_script', { code: 'job-0', request_id: 'r10a-0' });
  const job1 = await core.call('run_script', { code: 'job-1', request_id: 'r10a-1' });
  assert.equal(job1.state, 'queued');

  const origAcquire = core.arbiter.acquire.bind(core.arbiter);
  let failOnce = true;
  core.arbiter.acquire = (...args) => {
    if (failOnce && args[0] === job1.job_id) {
      failOnce = false;
      throw new Error('simulated sync acquire throw');
    }
    return origAcquire(...args);
  };

  launched[0].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(job0.job_id).done;

  const receipt1 = await Promise.race([
    core.jobs.get(job1.job_id).done,
    new Promise((_, rej) => setTimeout(() => rej(new Error('job1.done hung after sync throw')), 500)),
  ]);
  assert.equal(receipt1.state, 'error');
  assert.equal(core.active, null, 'active must be cleared after sync launch throw');
  assert.equal(core.arbiter.lease, null, 'arbiter lease must be clean');

  // Foreground must remain usable for subsequent jobs
  const job2 = await core.call('run_script', { code: 'job-2', request_id: 'r10a-2' });
  assert.equal(job2.state, 'running');
  launched[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(job2.job_id).done;
});

test('V7.1 #10b: targeted stop({ job_id }) marks explicitStop so queued follow-up job drains cleanly', async (t) => {
  const { runner, launched } = makeControlledRunner();
  const core = new DaemonCore({ body: new FakeBodyAdapter(), runner, syncWaitMs: 5 });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const job0 = await core.call('run_script', { code: 'job-0', request_id: 'r10b-0' });
  const job1 = await core.call('run_script', { code: 'job-1', request_id: 'r10b-1' });
  assert.equal(job1.state, 'queued');

  const stopRes = await core.call('stop', { job_id: job0.job_id });
  assert.equal(stopRes.state, 'stopping');
  assert.equal(core.jobs.get(job0.job_id).explicitStop, true);

  await core.jobs.get(job0.job_id).done;
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(core.status().queue_paused, false, 'targeted stop must not freeze remaining queue');
  assert.equal(launched.length, 2, 'queued job-1 must drain after targeted stop of job-0');
  assert.equal(core.active?.id, job1.job_id);

  launched[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(job1.job_id).done;
});

test('V7.1 #11: MissionSupervisor uses getBody() for failedClusters dimension and postWorldRev', async (t) => {
  const dir = await withTempDir(t);
  const store = new MemoryStore({ dir });
  await store.load({ worldKey: 'nether-test', profile: 'local' });

  const fakeNetherBody = {
    epoch: 7,
    worldQuery: () => ({ sectionRev: 42 }),
    snapshot: () => ({
      dimension: 'the_nether',
      pos: { x: 10, y: 64, z: 10 },
      inventory: {},
      health: 20,
      food: 20,
    }),
  };

  let runs = 0;
  const fakeRunner = {
    async run() {
      runs += 1;
      return {
        state: 'ok',
        effects: FX.CONFIRMED,
        api_calls: 1,
        returned: {
          status: 'partial',
          playbook: 'gather',
          reason: 'unreachable_cluster',
          remaining: 4,
          confirmed: { obtained: 0 },
          bookState: { failedClusters: ['12,64,-8'] },
        },
      };
    },
  };

  const supervisor = new MissionSupervisor({
    getRunner: () => fakeRunner,
    getBody: () => fakeNetherBody,
    getMemoryStore: () => store,
    getWorldKey: () => 'nether-test',
    stallThreshold: 2,
    maxSegments: 2,
  });

  const handle = supervisor.start(
    { mode: 'playbook', playbook: 'gather', params: { item: 'quartz', target: 4 } },
    { dispatchCapability: async () => ({}) }
  );
  await handle.done;
  assert.ok(runs >= 1);

  assert.deepEqual(
    supervisor._getActiveFailedClusters('the_nether'),
    ['12,64,-8'],
    'failed cluster in the_nether must be keyed under the_nether'
  );
  assert.deepEqual(
    supervisor._getActiveFailedClusters('overworld'),
    [],
    'failed cluster in the_nether must not leak into overworld'
  );

  const stalls = Object.values(store.worldGet({ worldKey: 'nether-test' }).stalls ?? {});
  assert.ok(stalls.length > 0, 'stall should be recorded in memoryStore');
  assert.ok(
    stalls.some((s) => s.worldRevBucket === 10),
    `postWorldRev should derive worldRevBucket=10 from getBody().worldQuery().sectionRev=42, got ${JSON.stringify(stalls)}`
  );
  await store.flush();
});

test('V7.1 #12: non-owner social chat never writes MemoryStore; commitments only fulfill on confirmed drop-to-player or designated chest write', () => {
  let now = 1_000_000;
  let invSeq = 1;
  let ironCount = 8;
  const store = new MemoryStore({ clock: () => now });
  const chat = new OwnerChatController({
    getBody: () => ({
      chat: () => {},
      slotSnapshot: () => ({
        stale: false,
        epoch: 1,
        inventorySeq: invSeq,
        slots: Array.from({ length: 46 }, (_, i) => (i === 9 && ironCount > 0 ? { name: 'iron_ingot', count: ironCount } : null)),
      }),
      snapshot: () => ({ nearby: [] }),
    }),
    getState: () => 'ready',
    getEpoch: () => 1,
    getProfileMeta: () => ({ username: 'GeminiOVO' }),
    getMemoryStore: () => store,
    getWorldKey: () => 'coop',
    ambientChat: true,
    clock: () => now,
  });

  chat.handleInventory();

  // Friend chat asking for items must NOT write directly to MemoryStore
  const sFriend = chat.handleSocialChat({ name: 'Alice', text: '帮我带点 4 个铁锭' }, { role: 'friend', channel: 'whisper', onlinePlayers: 3 });
  assert.equal(sFriend.commitment, null, 'non-owner chat must never persist commitment directly');
  assert.equal(store.listCommitments('coop').length, 0);
  assert.equal(sFriend.commitmentRequest?.item, 'iron_ingot');
  assert.equal(sFriend.commitmentRequest?.count, 4);

  // Brain explicitly records commitment via memory tool
  store.addCommitment('coop', {
    player: 'Alice',
    role: 'friend',
    kind: 'deliver',
    item: 'iron_ingot',
    count: 4,
    targetPos: { x: 1, y: 64, z: 1 },
  });

  // Unrelated inventory decrease (crafting / smelting / discarding) must NOT fulfill commitment
  now += 5000;
  invSeq++;
  ironCount = 2;
  chat.handleInventory();
  assert.equal(store.listCommitments('coop', { status: 'open' }).length, 1, 'inventory drop alone must not fulfill commitment');

  // Passive container observation (wrong chest OR unconfirmed observation on target chest) must NOT fulfill commitment
  now += 5000;
  chat.verifyCommitmentsFromContainerSnapshot({ containerKey: 'overworld|99,64,99', items: [{ name: 'iron_ingot', count: 0 }] }, now);
  chat.verifyCommitmentsFromContainerSnapshot({ containerKey: 'overworld|99,64,99', items: [{ name: 'iron_ingot', count: 10 }] }, now + 100);
  chat.verifyCommitmentsFromContainerSnapshot({ containerKey: 'overworld|1,64,1', items: [{ name: 'iron_ingot', count: 0 }] }, now + 200);
  chat.verifyCommitmentsFromContainerSnapshot({ containerKey: 'overworld|1,64,1', items: [{ name: 'iron_ingot', count: 10 }] }, now + 300);
  assert.equal(store.listCommitments('coop', { status: 'open' }).length, 1, 'passive/arbitrary container gain must not fulfill commitment');

  // Wrong target player drop must NOT fulfill Alice's commitment
  now += 5000;
  const wrongDrop = chat.verifyCommitmentsFromDropReceipt({
    toPlayer: 'Bob',
    item: 'iron_ingot',
    count: 4,
    status: 'ok',
    effects: FX.CONFIRMED,
  }, now);
  assert.equal(wrongDrop.length, 0);
  assert.equal(store.listCommitments('coop', { status: 'open' }).length, 1);

  // Confirmed drop targeting Alice fulfills only ONE 4-iron commitment (does not over-fulfill duplicates)
  store.addCommitment('coop', {
    player: 'Alice',
    role: 'friend',
    kind: 'deliver',
    item: 'iron_ingot',
    count: 4,
    targetPos: { x: 1, y: 64, z: 1 },
    dimension: 'overworld',
  });
  now += 5000;
  const rightDrop = chat.verifyCommitmentsFromDropReceipt({
    toPlayer: 'Alice',
    item: 'iron_ingot',
    count: 4,
    status: 'ok',
    effects: FX.CONFIRMED,
  }, now);
  assert.equal(rightDrop.length, 1, 'a single 4-item drop must consume count and fulfill only one 4-item commitment');
  assert.equal(store.listCommitments('coop', { status: 'fulfilled' }).length, 1);
  assert.equal(store.listCommitments('coop', { status: 'open' }).length, 1);

  // Designated chest confirmed write fulfills Bob's chest commitment; wrong chest or wrong dimension does not
  now += 5000;
  store.addCommitment('coop', {
    player: 'Bob',
    role: 'friend',
    kind: 'deliver',
    item: 'coal',
    count: 6,
    targetPos: { x: 5, y: 64, z: 5 },
    dimension: 'overworld',
  });
  const wrongDimChest = chat.verifyCommitmentsFromContainerReceipt({
    containerKey: 'the_nether|5,64,5',
    pos: { x: 5, y: 64, z: 5 },
    dimension: 'the_nether',
    deltaByItem: { coal: 6 },
    confirmedWrite: true,
  }, now);
  assert.equal(wrongDimChest.length, 0, 'cross-dimension chest at same coords must not fulfill overworld commitment');
  const wrongChest = chat.verifyCommitmentsFromContainerReceipt({
    containerKey: 'overworld|9,64,9',
    pos: { x: 9, y: 64, z: 9 },
    deltaByItem: { coal: 6 },
    confirmedWrite: true,
  }, now);
  assert.equal(wrongChest.length, 0);

  const rightChest = chat.verifyCommitmentsFromContainerReceipt({
    containerKey: 'overworld|5,64,5',
    pos: { x: 5, y: 64, z: 5 },
    deltaByItem: { coal: 6 },
    confirmedWrite: true,
  }, now + 100);
  assert.equal(rightChest.length, 1);
  assert.equal(store.listCommitments('coop', { player: 'Bob', status: 'open' }).length, 0);
});

test('V7.1 Should Fix: DaemonCore.setPhase(READY) syncs body.readinessState() to preserve post-respawn ready/recovering', async (t) => {
  const body = new FakeBodyAdapter();
  const core = new DaemonCore({ body, syncWaitMs: 5 });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  body._readiness = 'ready/recovering';
  core.setPhase(C.READY);
  assert.equal(core.readinessState(), 'ready/recovering', 'setPhase(READY) must not clobber body ready/recovering');

  body._readiness = 'ready/available';
  core.setPhase(C.READY);
  assert.equal(core.readinessState(), 'ready/available');
});
