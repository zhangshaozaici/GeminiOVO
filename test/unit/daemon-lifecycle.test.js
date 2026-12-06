import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ActionArbiter, DaemonCore, EventLog, MemoryStore, MissionSupervisor, PrivateHttpServer, RuntimeStateTracker,
} from '../../dist/daemon/index.js';
import { isAttentionEvent } from '../../dist/daemon/event-log.js';
import {
  buildCompactBodyProgress, classifyCapabilityOutcome, extractCapSubAction,
  normalizeReconnectConfig, projectCompactReceipt, summarizeProgressMetrics,
} from '../../dist/daemon/receipt-projector.js';
import { DiagnosticLedger, ScriptRunner } from '../../dist/runner/index.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { createMutationRecord, deriveOperationContext } from '../../dist/body/action-txn.js';
import { executeWindow } from '../../dist/body/v5/window-executor.js';
import { windowTransportMethods } from '../../dist/body/inventory/window-transport.js';
import { CommandPolicy, OwnerRegistry } from '../../dist/policy/index.js';
import {
  API_VERSION, CONNECTION_STATES as C, ContractError, EFFECT_CERTAINTY as FX,
  ERROR_CODES as E, PROTOCOL_VERSION, SCRIPT_CAPABILITIES, classifyReceipt,
} from '../../dist/contracts/index.js';

const nextTick = () => new Promise((r) => setImmediate(r));
const flushMicro = () => Promise.resolve().then(() => Promise.resolve());
const makeBodyStub = (opts = {}) => new FakeBodyAdapter(opts);

function withTempDir(t, prefix = 'gvo-lc-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeControlledRunner({ autoResolveStop = true } = {}) {
  const launched = [];
  const runner = {
    start(code, dispatch) {
      const d = Promise.withResolvers();
      const rec = { code, dispatch, deferred: d, stopped: false, softYielded: false };
      launched.push(rec);
      return {
        done: d.promise,
        stop() { rec.stopped = true; if (autoResolveStop) d.resolve({ state: 'stopped', effects: FX.CONFIRMED }); },
        softYield() { rec.softYielded = true; d.resolve({ state: 'stopped', effects: FX.CONFIRMED, reason: 'owner_query_yield' }); },
      };
    },
  };
  return { runner, launched };
}

async function makeDaemon(t, { body = makeBodyStub(), autoConnect = true, profile = 'local', ...opts } = {}) {
  const core = new DaemonCore({ body, tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false, ...opts });
  t.after(() => core.close());
  if (autoConnect) await core.call('connect', { profile });
  return { body, core };
}

const proposal = (core, overrides = {}) => ({
  kind: 'autonomy_proposal', epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration, sampleAt: Date.now(), ...overrides,
});

const onAbortPromise = (ctx, onAbort) => new Promise((res, rej) => ctx.signal.addEventListener('abort', () => onAbort(res, rej), { once: true }));

test('connection phase gating, single login, readiness sync, mid-login respawn, multi-profile switch, and transient reconnect', async (t) => {
  const spawn = Promise.withResolvers();
  const body = makeBodyStub();
  body.waitForSpawn = () => spawn.promise;
  const { core } = await makeDaemon(t, { body, autoConnect: false });

  await assert.rejects(core.call('connect', { profile: 'example.net:25565' }), { code: E.BAD_ARGUMENT });
  const c1 = core.call('connect', { profile: 'local' });
  const c2 = core.call('connect', { profile: 'local' });
  assert.equal(core.status().state, C.CONNECTING);
  await flushMicro();
  assert.equal(core.status().state, C.SPAWNING);
  await assert.rejects(core.call('say', { text: 'hey', request_id: 'r-pre' }), { code: E.NOT_CONNECTED });
  spawn.resolve();
  await Promise.all([c1, c2]);
  assert.equal(body.logins, 1);

  // V7.1 Should Fix: setPhase(READY) preserves ready/recovering; onReadiness emits folded readiness event.
  body._readiness = 'ready/recovering';
  core.setPhase(C.READY);
  assert.equal(core.readinessState(), 'ready/recovering');
  body.emit('readiness', { epoch: core.epoch, state: 'ready/available', reason: 'settled' });
  assert.equal(core.readinessState(), 'ready/available');
  assert.ok(core.events.read().events.some((e) => e.type === 'readiness' && e.state === 'ready/available'));

  // Mid-login death/respawn resolves connect() with controller intact; post-respawn failure leaves OFFLINE.
  await core.call('disconnect');
  let spawnCalls = 0;
  const sp1 = Promise.withResolvers(), sp2 = Promise.withResolvers();
  body.waitForSpawn = () => (++spawnCalls === 1 ? sp1.promise : sp2.promise);
  const conn = core.call('connect', { profile: 'local' }, { client: 'drv-a' });
  await flushMicro();
  body.emit('lifecycle', { epoch: core.epoch, type: 'death' });
  body.emit('lifecycle', { epoch: core.epoch, type: 'respawn' });
  sp2.resolve();
  const ready = await conn;
  assert.equal(ready.state, C.READY);
  assert.equal(ready.controller, 'drv-a');
  body.emit('lifecycle', { epoch: core.epoch, type: 'dimension', dimension: 'the_nether' });
  await nextTick();
  const lc = core.events.read().events.filter((e) => ['death', 'respawn', 'dimension'].includes(e.type));
  assert.deepEqual(lc.map((e) => e.type), ['death', 'respawn', 'dimension']);
  assert.equal(lc[2].dimension, 'the_nether');

  await core.call('disconnect', {}, { client: 'drv-a' });
  let failCalls = 0;
  body.waitForSpawn = () => (++failCalls === 1 ? Promise.withResolvers().promise : Promise.reject(new Error('spawn failed')));
  const badConn = core.call('connect', { profile: 'local' }, { client: 'drv-b' });
  await flushMicro();
  body.emit('lifecycle', { epoch: core.epoch, type: 'death' });
  body.emit('lifecycle', { epoch: core.epoch, type: 'respawn' });
  await assert.rejects(badConn, { code: E.NOT_CONNECTED });
  assert.equal(core.state, C.OFFLINE);
  assert.equal(core.controller, null);

  // Multi-profile resolveProfileServices rebinds fall-water arbiter, switches services, unbinds old body.
  const bindings = [];
  const trackBody = (label) => {
    const b = makeBodyStub(), orig = b.setFallWaterLeaseHandler.bind(b);
    b.setFallWaterLeaseHandler = (handler) => { if (handler) bindings.push({ label, handler }); return orig(handler); };
    return b;
  };
  const alphaBody = trackBody('alpha'), betaBody = trackBody('beta');
  const { core: multi } = await makeDaemon(t, {
    body: alphaBody, autoConnect: false, profiles: ['alpha', 'beta'],
    profileMeta: new Map([['alpha', { name: 'alpha', autoDefend: true }], ['beta', { name: 'beta', autoDefend: false, fallWaterReflex: true }]]),
    resolveProfileServices: (p) => (p === 'alpha'
      ? { owners: new OwnerRegistry({ owners: ['Alice'] }), commandPolicy: new CommandPolicy({ cheatShortcuts: false }), body: alphaBody }
      : { owners: new OwnerRegistry({ owners: ['Bob'] }), commandPolicy: new CommandPolicy({ cheatShortcuts: true }), body: betaBody }),
  });
  await multi.call('connect', { profile: 'alpha' });
  alphaBody.playerChat('Alice', 'hi');
  assert.equal(multi.events.read().events.at(-1).type, 'query');
  assert.equal(multi.status().cheat_shortcuts, false);
  await multi.call('disconnect');
  await multi.call('connect', { profile: 'beta' });
  assert.equal(multi.status().cheat_shortcuts, true);
  assert.equal(alphaBody.listenerCount('reflex'), 0);
  assert.equal(betaBody.listenerCount('reflex'), 1);
  assert.deepEqual(bindings.map((b) => b.label), ['alpha', 'beta']);
  betaBody.emit('lifecycle', { epoch: multi.epoch, type: 'end' });
  await nextTick();
  assert.equal(multi.state, C.OFFLINE);

  // Explicit reconnect retries transient 'end' while 'kicked' stays offline.
  const recBody = makeBodyStub();
  const { core: recCore } = await makeDaemon(t, { body: recBody, reconnect: { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 20 } });
  recBody.emit('lifecycle', { epoch: recCore.epoch, type: 'end', reason: 'ECONNRESET' });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(recCore.state, C.READY);
  assert.equal(recBody.logins, 2);
  recBody.emit('lifecycle', { epoch: recCore.epoch, type: 'kicked', reason: 'banned' });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(recCore.state, C.OFFLINE);
  assert.equal(recBody.logins, 2);
});

test('status() before connect() preserves disk MemoryStore, pre-load merges safely, and tombstones block sync lessons (V7.1 #7a/#7b)', async (t) => {
  const dir = withTempDir(t, 'gvo-mem-');
  const seed = new MemoryStore({ dir });
  await seed.load({ worldKey: 'local', profile: 'local' });
  seed.markLandmark({ worldKey: 'local', id: 'home', kind: 'home', label: '基地', pos: { x: 100, y: 64, z: -50 }, dimension: 'overworld' });
  seed.remember({ worldKey: 'local', profile: 'local', scope: 'world', id: 'disk-note', text: '磁盘旧笔记' });
  seed.setProject('local', { rev: 2, intent: '挖钻石', reason: '做附魔台', milestones: [], wait: null, updatedAt: 100 });
  seed.forget({ worldKey: 'local', profile: 'local', id: 'muted-id', scope: 'world' });
  const skipped = seed.remember({ worldKey: 'local', profile: 'local', scope: 'character', id: 'muted-id', text: 'no', source: 'sync' });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'tombstoned');
  await seed.flush();

  const restarted = new MemoryStore({ dir });
  const { core } = await makeDaemon(t, { autoConnect: false, memoryStore: restarted, syncWaitMs: 5 });
  assert.equal((await core.call('status', {})).state, C.OFFLINE);
  assert.equal(restarted.getHome('local'), null);
  await core.call('connect', { profile: 'local' });
  const loaded = restarted.worldGet({ worldKey: 'local' });
  assert.deepEqual({ x: loaded.home.x, y: loaded.home.y, z: loaded.home.z }, { x: 100, y: 64, z: -50 });
  assert.ok(loaded.notes.some((n) => n.id === 'disk-note'));

  const racing = new MemoryStore({ dir });
  racing.remember({ worldKey: 'local', profile: 'local', scope: 'world', id: 'pre-load-note', text: '竞态写入' });
  await racing.loadWorld('local');
  await racing.flush();
  const verify = new MemoryStore({ dir });
  await verify.load({ worldKey: 'local', profile: 'local' });
  const merged = verify.worldGet({ worldKey: 'local' });
  assert.ok(merged.notes.some((n) => n.id === 'disk-note') && merged.notes.some((n) => n.id === 'pre-load-note'));
});

test('death/dimension lease revocation, StopLatch 2-axis owner halt persistence, releaseControlKeys, and quarantine', async (t) => {
  const body = makeBodyStub();
  const { core } = await makeDaemon(t, { body, owners: new OwnerRegistry({ owners: ['Alex'] }), ownerAck: false });
  const started = Promise.withResolvers(), clean = Promise.withResolvers(), spawn = Promise.withResolvers();
  body.execute = (_id, _args, ctx) => { started.resolve(); return onAbortPromise(ctx, (_r, rej) => rej(new Error('revoked'))); };
  body.stopControls = () => clean.promise;
  body.waitForSpawn = () => spawn.promise;
  const rejected = assert.rejects(core.runReflex({ epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration, idle: { id: 'mc.move', args: { to: { x: 0, y: 64, z: 0 } } } }), /revoked/);
  await started.promise;
  const lease = core.arbiter.lease;
  body.emit('lifecycle', { epoch: core.epoch, type: 'death' });
  assert.equal(lease.signal.aborted, true);
  assert.equal(core.state, C.SPAWNING);
  body.emit('lifecycle', { epoch: core.epoch, type: 'dimension' });
  spawn.resolve();
  await nextTick();
  assert.equal(core.state, C.SPAWNING);
  clean.resolve(true);
  await rejected;
  await nextTick();
  assert.equal(core.arbiter.lease, null);
  assert.equal(core.state, C.READY);
  body.stopControls = () => true;
  body.waitForSpawn = () => Promise.resolve();

  // Owner chat halt survives dimension, death, reconnect, disconnect+connect, and repeated global stop().
  body.playerChat('Alex', '先停一下');
  const haltSeq = core.stopLatch.haltQuerySeq;
  for (const type of ['dimension', 'death']) {
    body.emit('lifecycle', { epoch: core.epoch, type, ...(type === 'dimension' && { dimension: 'the_nether' }) });
    await nextTick();
  }
  await core.disconnect({ preserveReconnect: true });
  await core.connect('local', { fromReconnect: true });
  await core.call('disconnect');
  await core.call('connect', { profile: 'local' });
  const genBefore = core.stopLatch.stopGeneration;
  await core.call('stop');
  assert.deepEqual([core.stopLatch.stopGeneration, core.stopLatch.haltOrigin, core.stopLatch.haltQuerySeq], [genBefore + 1, 'owner_chat', haltSeq]);
  await assert.rejects(
    core.call('run_script', { code: 'return 1;', request_id: 'halt-fence' }),
    (err) => err?.code === E.INTERRUPTED && err?.details?.reason === 'owner_halt_unacknowledged',
  );
  body.execute = () => ({ status: 'ok', effects: FX.CONFIRMED });
  const resumed = await core.call('run_script', { code: 'return "ok";', request_id: 'halt-ack', processed_after: haltSeq });
  assert.equal(resumed.state, 'ok');
  assert.equal(core.stopLatch.halted, false);

  // Finished job_id stop is read-only; dirty+no-lease returns body_dirty; hanging callback quarantines.
  const prevGen = core.stopLatch.stopGeneration;
  core.arbiter.acquire('reflex', core.epoch, AUTONOMY_TIERS.IDLE_AUTONOMY);
  assert.equal((await core.call('stop', { job_id: resumed.job_id })).job_id, resumed.job_id);
  assert.equal(core.stopLatch.stopGeneration, prevGen);
  await core.call('stop');
  core.arbiter.dirty = true;
  assert.deepEqual(await core.call('stop'), { state: 'stopped', body_dirty: true });
  await core.call('disconnect');

  const hangBody = makeBodyStub(), began = Promise.withResolvers(), blocked = Promise.withResolvers();
  hangBody.execute = () => { began.resolve(); return blocked.promise; };
  const { core: qCore } = await makeDaemon(t, { body: hangBody, cleanupMs: 25, syncWaitMs: 1 });
  t.after(() => blocked.resolve());
  const { job_id } = await qCore.call('run_script', { code: 'await mc.dig({pos:{x:1,y:64,z:0}})', request_id: 'hang-q' });
  const done = qCore.active.done;
  await began.promise;
  assert.equal((await qCore.call('stop', { job_id })).state, 'stopping');
  assert.equal((await done).error.code, E.BODY_DIRTY);
  await assert.rejects(qCore.call('run_script', { code: 'return 1', request_id: 'hang-next' }), { code: E.BODY_DIRTY });
  blocked.resolve();
  await qCore.call('disconnect');
  await qCore.call('connect', { profile: 'local' });
  assert.equal(qCore.status().body_dirty, false);

  for (const outcome of ['ok', 'false', 'sync_throw', 'reject']) {
    const rb = makeBodyStub();
    rb.stopControls = () => true;
    rb.releaseControlKeys = () => (outcome === 'ok' ? true : outcome === 'false' ? false : outcome === 'sync_throw' ? (() => { throw new Error('sync'); })() : Promise.reject(new Error('async')));
    const { core: rc } = await makeDaemon(t, { body: rb });
    const relSpy = t.mock.method(rc.arbiter, 'release'), revSpy = t.mock.method(rc.arbiter, 'revoke');
    await rc.call('run_script', { request_id: `rk-${outcome}`, code: 'await mc.observe({what:"state"}); return true;' });
    assert.deepEqual([revSpy.mock.callCount(), relSpy.mock.callCount(), rc.arbiter.lease], [outcome === 'ok' ? 0 : 1, outcome === 'ok' ? 1 : 0, null], outcome);
  }
});

test('ActionArbiter: mutation stages, 6-tier priority, suspend/resume normalization, monotonic unknown, and signal threading', async (t) => {
  // 1. Shared mutation record through reflex pause across all 5 stages.
  for (const [stage, expected] of [['before', 'confirmed'], ['motion', 'confirmed'], ['settled', 'confirmed'], ['pending', 'unknown'], ['fence', 'unknown']]) {
    const body = makeBodyStub(), arbiter = new ActionArbiter(body);
    await body.connect('local', 1);
    const lease = arbiter.acquire('test', 1), record = createMutationRecord(), entered = Promise.withResolvers(), pos = { x: 2, y: 64, z: 1 };
    body.verifier.hasActiveWriteFence = (cur) => cur === record && stage === 'fence';
    const action = arbiter.execute(lease, true, (ctx) => {
      assert.equal(ctx.mutationRecord, record);
      if (stage !== 'before') { record.markInput(); record.recordObservedPose(pos); }
      if (stage === 'settled' || stage === 'pending') { const h = record.beginMutation({ kind: 'slot' }); if (stage === 'settled') record.confirmMutation(h); }
      entered.resolve();
      return onAbortPromise(ctx, (_r, rej) => rej(new ContractError(E.INTERRUPTED, 'paused', { details: { dispatch: stage === 'before' ? 'notSent' : 'sent' } })));
    }, { mutationRecord: record });
    await entered.promise;
    await arbiter.suspend(lease);
    assert.equal(arbiter.resume(lease), true);
    const receipt = await action;
    assert.deepEqual([receipt.reason, receipt.effects, classifyReceipt(receipt).canContinue], ['paused_by_reflex', expected, expected === 'confirmed'], stage);
    if (stage === 'motion') assert.deepEqual(receipt.pos, pos);
    arbiter.release(lease);
  }

  // 2. 6-tier preemption, nonPreemptible, revoke fencing, suspend/resume reason tagging, and dirty quarantine.
  const b = makeBodyStub();
  await b.connect('local', 1);
  const a = new ActionArbiter(b, { cleanupMs: 60 }), cog = a.acquire('job-1', 1);
  assert.deepEqual([a.canPreempt(AUTONOMY_TIERS.IDLE_AUTONOMY), a.canPreempt(AUTONOMY_TIERS.COMBAT_DEFENSE)], [false, true]);
  cog.nonPreemptible = true;
  assert.equal(a.canPreempt(AUTONOMY_TIERS.VITAL_ESCAPE), false);
  cog.nonPreemptible = false;
  const work = Promise.withResolvers(), active = a.execute(cog, true, () => work.promise);
  await Promise.resolve();
  const revoking = a.revoke(cog);
  await assert.rejects(a.execute(cog, true, () => assert.fail()), { code: E.INTERRUPTED });
  assert.throws(() => a.acquire('b', 1), { code: E.BODY_BUSY });
  work.resolve();
  await Promise.all([active, revoking]);

  const runPause = async (id, onAbort, doRevoke = false) => {
    const l = a.acquire(id, 1), s = Promise.withResolvers();
    const p = a.execute(l, true, (ctx) => { s.resolve(); return onAbortPromise(ctx, onAbort); });
    await s.promise;
    if (doRevoke) { await a.revoke(l); return p; }
    await a.suspend(l);
    assert.equal(l.revokeReason, 'preempted');
    assert.equal(a.resume(l), true);
    assert.equal(l.revokeReason, null);
    const out = await p;
    a.release(l);
    return out;
  };
  const rMid = await runPause('eat-pause', (res) => res({ status: 'unconfirmed', dispatch: 'sent', effects: 'unknown', confirmed: false, reason: 'aborted' }));
  assert.deepEqual([rMid.reason, rMid.effects], ['paused_by_reflex', FX.UNKNOWN]);
  assert.equal((await runPause('manual-stop', (res) => res({ status: 'blocked', reason: 'interrupted', effects: 'confirmed' }), true)).reason, 'interrupted');
  const lDirty = a.acquire('dirty', 1);
  b.stopControls = () => false;
  await assert.rejects(a.revoke(lDirty), { code: E.BODY_DIRTY });
  assert.throws(() => a.acquire('next', 1), { code: E.BODY_DIRTY });

  // 3. Uncredited melee vs unsettled slot, monotonic unknown merge, dangling write revoke, and signal threading.
  const { body: bm, core: cm } = await makeDaemon(t);
  let pendingDebit = false, writes = 0;
  bm.execute = (id, _args, op) => {
    if (id === 'mc.attack') {
      op.mutationRecord.markInput();
      if (pendingDebit) op.mutationRecord.beginMutation({ kind: 'slot' });
      return { status: 'unconfirmed', effects: 'unknown', dispatch: 'sent', reason: 'unconfirmed_hit', hits: 1, shotsFired: 0, confirmedHits: 0, killCredit: null };
    }
    writes++;
    return { effects: 'confirmed' };
  };
  for (pendingDebit of [false, true]) {
    const r = await cm.call('run_script', { request_id: 'melee-' + pendingDebit, code: `const a=await mc.attack({target:'zombie'}); try { await mc.use({via:'held'}); } catch {} return a;` });
    assert.deepEqual([r.effects, writes], [pendingDebit ? FX.UNKNOWN : FX.CONFIRMED, 1]);
  }

  const { runner, launched } = makeControlledRunner({ autoResolveStop: false });
  const b2 = makeBodyStub(), { core: c2 } = await makeDaemon(t, { body: b2, runner, cleanupMs: 40 });
  let mode = 'partial', observedSignal = null;
  const stopCtrls = Promise.withResolvers();
  b2.execute = (_id, _args, ctx) => (mode === 'partial'
    ? Promise.reject(new ContractError(E.UNCONFIRMED_EFFECT, 'partial', { details: { effects: 'partial', confirmedBlocks: 2 } }))
    : ((observedSignal = ctx.signal), onAbortPromise(ctx, (_r, rej) => rej(new Error('aborted')))));
  const p1 = c2.call('run_script', { code: 'x', request_id: 'mono' });
  await Promise.resolve();
  await assert.rejects(launched[0].dispatch('mc.move', { to: { x: 1, y: 64, z: 0 } }), { code: E.UNCONFIRMED_EFFECT });
  const sp = c2.call('stop');
  launched[0].deferred.resolve({ state: 'stopped', effects: FX.UNKNOWN });
  const [r1] = await Promise.all([p1, sp]);
  assert.deepEqual([r1.effects, r1.body_progress.effects], [FX.UNKNOWN, 'partial']);

  mode = 'hang';
  const p2 = c2.call('run_script', { code: 'dangling', request_id: 'dangling' });
  await Promise.resolve();
  const dangling = launched[1].dispatch('mc.move', { to: { x: 2, y: 64, z: 0 } }).catch(() => {});
  await Promise.resolve();
  launched[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: 7 });
  await Promise.all([p2, dangling]);
  assert.equal(c2.arbiter.lease, null);

  b2.stopControls = () => { stopCtrls.resolve(); return true; };
  const runnerAbort = new AbortController(), p3 = c2.call('run_script', { code: 'timeout', request_id: 'sig-thread' });
  await Promise.resolve();
  const rpc3 = launched[2].dispatch('mc.move', { to: { x: 3, y: 64, z: 0 } }, { signal: runnerAbort.signal }).catch((e) => e);
  await Promise.resolve();
  runnerAbort.abort(new ContractError(E.TIMEOUT, 'wall limit'));
  await stopCtrls.promise;
  assert.equal(observedSignal.aborted, true);
  await rpc3;
  launched[2].deferred.resolve({ state: 'error', effects: FX.UNKNOWN, error: { code: E.TIMEOUT, message: 'wall limit' } });
  assert.equal((await p3).error.code, E.TIMEOUT);
});

test('ReflexOrchestrator: StopLatch gates, preemption, resampling, exit backoff, script pause/resume, targeted stop, and reservations', async (t) => {
  const vitalEscape = (core, extra = {}) => proposal(core, {
    tier: AUTONOMY_TIERS.VITAL_ESCAPE, id: 'mc.move', args: { to: { x: 20, y: 64, z: 0 }, route: 'safe' },
    hazard: 'drowning', safeOnly: true, regionKey: '0,16,0', exitKey: '20,64,0', stateSig: 'rev:5:flow:0', ...extra,
  });

  // 1. StopLatch gates + halted escape rules + THREAT_RESPONSE resample + IDLE->COMBAT preemption.
  const body = makeBodyStub();
  const calls = [];
  body.hasActiveHazard = (h) => h === 'lava' || h === 'drowning';
  body.execute = (id, args) => { calls.push({ id, args }); return { effects: FX.CONFIRMED }; };
  const { core } = await makeDaemon(t, { body, profileMeta: new Map([['local', { name: 'local', autoDefend: false }]]) });

  await core.runReflex({ epoch: core.epoch, tier: AUTONOMY_TIERS.IDLE_AUTONOMY, id: 'mc.use', args: { via: 'held' } });
  await core.call('stop');
  const haltedAt = core.stopLatch.haltedAt;
  for (const bad of [
    vitalEscape(core, { sampleAt: haltedAt - 1, hazard: 'lava' }),
    vitalEscape(core, { sampleAt: haltedAt + 5, hazard: 'lava', args: { to: { x: 1, y: 64, z: 0 }, route: 'safe', maxBreak: 1 } }),
    vitalEscape(core, { sampleAt: haltedAt + 5, hazard: 'lava', args: { to: { x: 1, y: 64, z: 0 }, route: 'wilderness' }, safeOnly: false }),
    proposal(core, { sampleAt: haltedAt + 5, tier: AUTONOMY_TIERS.COMBAT_DEFENSE, id: 'mc.attack', args: { target: 'zombie' } }),
  ]) await core.runReflex(bad);
  assert.deepEqual(calls, []);
  await core.runReflex(vitalEscape(core, { sampleAt: haltedAt + 10, args: { awayFrom: { x: 0, y: 64, z: 0 }, route: 'safe', maxBreak: 0, maxPlace: 0 } }));
  assert.equal(calls.length, 1);

  await core.call('run_script', { code: 'return 1', request_id: 'resume-autonomy' });
  body.resampleReflex = undefined;
  body.nearbyEntities = () => [{ id: 14, name: 'creeper', pos: { x: 5, y: 64, z: 2 } }];
  const resampled = await core._resampleThreatResponse({ id: 'mc.move', tier: AUTONOMY_TIERS.THREAT_RESPONSE, targetId: 14, args: { awayFrom: { x: 3, y: 64, z: 0 }, route: 'safe' } });
  assert.deepEqual(resampled.args.awayFrom, { x: 5, y: 64, z: 2 });
  assert.equal('from' in resampled.args, false);

  const idleStarted = Promise.withResolvers();
  const order = [];
  body.execute = (id, args, ctx) => {
    order.push(id);
    if (id === 'mc.move' && args?.to?.x === 1) { idleStarted.resolve(); return onAbortPromise(ctx, (_r, rej) => rej(new Error('preempted'))); }
    return { effects: FX.CONFIRMED };
  };
  body.emit('reflex', proposal(core, { tier: AUTONOMY_TIERS.IDLE_AUTONOMY, id: 'mc.move', args: { to: { x: 1, y: 64, z: 0 }, range: 1 } }));
  await idleStarted.promise;
  body.emit('reflex', proposal(core, { tier: AUTONOMY_TIERS.COMBAT_DEFENSE, id: 'mc.attack', args: { target: 'zombie', maxHits: 1 } }));
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(order, ['mc.move', 'mc.attack']);

  // 2. Backed-off VITAL_ESCAPE suppresses without revoking foreground; viable alternate switches & runs.
  const { runner: rV, launched: lV } = makeControlledRunner();
  const bV = makeBodyStub();
  bV.hasActiveHazard = (h) => h === 'drowning';
  let stopCtrlsV = 0;
  bV.stopControls = () => { stopCtrlsV++; return true; };
  const { core: cV } = await makeDaemon(t, { body: bV, runner: rV, syncWaitMs: 5000 });
  const now = Date.now();
  cV.reflex.recordReflexOutcome({
    action: 'mc.move', tier: AUTONOMY_TIERS.VITAL_ESCAPE, threw: true, reason: 'swim_stalled',
    hazard: 'drowning', regionKey: '0,16,0', exitKey: '20,64,0', stateSig: 'rev:5:flow:0', now, epoch: cV.epoch, stopGeneration: cV.stopLatch.stopGeneration,
  });
  const fgStart = Promise.withResolvers();
  const fgRel = Promise.withResolvers();
  const execV = [];
  bV.execute = async (id, args) => { execV.push({ id, args }); if (id === 'mc.move' && args.to?.x === 1) { fgStart.resolve(); await fgRel.promise; } return { effects: FX.CONFIRMED }; };
  const fg1 = cV.call('run_script', { code: 'fg1', request_id: 'vb-1' });
  await nextTick();
  const fgLease = cV.arbiter.lease;
  const rpc1 = lV[0].dispatch('mc.move', { to: { x: 1, y: 64, z: 0 } });
  await fgStart.promise;
  await cV.runReflex(vitalEscape(cV, { sampleAt: now + 50, alternateExits: [{ pos: { x: 20, y: 64, z: 0 }, exitKey: '20,64,0', regionKey: '0,16,0', stateSig: 'rev:5:flow:0' }] }));
  assert.equal(cV.arbiter.lease, fgLease);
  assert.equal(stopCtrlsV, 0);
  fgRel.resolve();
  await rpc1;
  lV[0].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await fg1;
  await cV.runReflex(vitalEscape(cV, { sampleAt: now + 100, alternateExits: [{ pos: { x: 22, y: 64, z: 0 }, exitKey: '22,64,0', regionKey: '0,16,0', stateSig: 'rev:5:flow:0' }] }));
  assert.equal(execV.at(-1).args.to.x, 22);

  // 3. Real ScriptRunner survives tier-30/40 pause (notSent -> confirmed, sent -> unknown).
  const bScript = makeBodyStub({ inventory: { oak_planks: 2 } });
  const { core: cScript } = await makeDaemon(t, { body: bScript, syncWaitMs: 5000 });
  let moveStarted = Promise.withResolvers();
  let moveMode = 'notSent';
  bScript.execute = (id, _args, ctx) => (id === 'mc.move'
    ? (moveStarted.resolve(), onAbortPromise(ctx, (_r, rej) => rej(new ContractError(E.INTERRUPTED, 'paused', { details: moveMode === 'notSent' ? { dispatch: 'notSent' } : { dispatch: 'sent', effects: 'unknown' } }))))
    : { status: 'ok', hits: 1, effects: FX.CONFIRMED });
  const j1Call = cScript.call('run_script', { request_id: 'mf2-ns', code: `const first=await mc.move({to:{x:3,y:64,z:0}}); const second=await mc.equip({item:'oak_planks',destination:'hand'}); return {first,second};` });
  await moveStarted.promise;
  await cScript.runReflex(proposal(cScript, { tier: AUTONOMY_TIERS.COMBAT_DEFENSE, id: 'mc.attack', args: { target: 'zombie' }, targetId: 11 }));
  const j1 = await j1Call;
  assert.equal(j1.returned.first.reason, 'paused_by_reflex');
  assert.equal(j1.returned.first.effects, FX.CONFIRMED);
  assert.equal(j1.returned.second.effects, FX.CONFIRMED);

  moveMode = 'sentUnknown';
  moveStarted = Promise.withResolvers();
  const j2Call = cScript.call('run_script', { request_id: 'mf2-su', code: `return await mc.move({to:{x:4,y:64,z:0}});` });
  await moveStarted.promise;
  await cScript.runReflex(proposal(cScript, { tier: AUTONOMY_TIERS.BODY_MAINTENANCE, id: 'mc.use', args: { via: 'held' }, urgent: true }));
  const j2 = await j2Call;
  assert.equal(j2.returned.reason, 'paused_by_reflex');
  assert.equal(j2.effects, FX.UNKNOWN);

  // 4. Targeted stop on reflex-paused job preserves live reflex; RPC gap blocks tier-60/non-urgent eat; silent gaze & backoff metrics.
  const b2 = makeBodyStub(), digStarted = Promise.withResolvers(), refStarted = Promise.withResolvers(), refGate = Promise.withResolvers();
  let stopCtrls = 0, reflexAbortedMidRun = false;
  b2.stopControls = () => { stopCtrls++; return true; };
  b2.releaseControlKeys = () => true;
  b2.execute = (id, _args, ctx) => {
    if (id === 'mc.dig') { digStarted.resolve(); return onAbortPromise(ctx, (_r, rej) => rej(new ContractError(E.INTERRUPTED, 'dig paused', { details: { dispatch: 'notSent', effects: 'confirmed' } }))); }
    if (id === 'mc.attack') { refStarted.resolve(); return refGate.promise.then(() => { reflexAbortedMidRun = ctx.signal.aborted; return { status: 'ok', killed: true, effects: FX.CONFIRMED }; }); }
    return { status: 'ok', effects: FX.CONFIRMED };
  };
  const { runner: r2, launched: l2 } = makeControlledRunner(), { core: c2 } = await makeDaemon(t, { body: b2, runner: r2, syncWaitMs: 5 });
  const pj = await c2.call('run_script', { code: 'dig', request_id: 'p1-2-job' });
  const digRpc = l2[0].dispatch('mc.dig', { pos: { x: 1, y: 64, z: 0 } }).catch(() => {});
  await digStarted.promise;
  const refRun = c2.runReflex(proposal(c2, { tier: AUTONOMY_TIERS.COMBAT_DEFENSE, id: 'mc.attack', args: { target: 'zombie' } }));
  await refStarted.promise;
  const activeReflexLease = c2.arbiter.lease;
  stopCtrls = 0;
  assert.equal((await c2.call('stop', { job_id: pj.job_id })).state, 'stopping');
  await c2.jobs.get(pj.job_id).done;
  assert.deepEqual([c2.arbiter.lease === activeReflexLease, activeReflexLease.signal.aborted, stopCtrls], [true, false, 0]);
  refGate.resolve();
  await Promise.all([refRun, digRpc]);
  assert.equal(reflexAbortedMidRun, false);

  const executed = [];
  b2.execute = (id) => { executed.push(id); return { status: 'ok', effects: FX.CONFIRMED }; };
  const gapCall = c2.call('run_script', { code: 'gap', request_id: 'gap-check' });
  await nextTick();
  await c2.runReflex(proposal(c2, { tier: AUTONOMY_TIERS.IDLE_AUTONOMY, id: 'mc.move', ruleId: 'idle_pickup', args: { entityId: 99, route: 'safe' } }));
  await c2.runReflex(proposal(c2, { tier: AUTONOMY_TIERS.BODY_MAINTENANCE, id: 'mc.use', args: { via: 'held' }, urgent: false }));
  assert.deepEqual(executed, []);
  await c2.runReflex(proposal(c2, { tier: AUTONOMY_TIERS.BODY_MAINTENANCE, id: 'mc.use', args: { via: 'held' }, urgent: true }));
  assert.deepEqual(executed, ['mc.use']);
  l2[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await c2.jobs.get((await gapCall).job_id).done;

  const cursor = c2.events.seq;
  await c2.runReflex(proposal(c2, { tier: AUTONOMY_TIERS.IDLE_AUTONOMY, id: 'mc.look', silent: true, args: { entityId: 7 } }));
  assert.deepEqual([c2.events.seq, c2.metrics.reflex.silent], [cursor, 1]);

  const scope = { dropId: 15, epoch: c2.epoch, stopGeneration: c2.stopLatch.stopGeneration, sectionRev: 0, now: 100 };
  c2.reflex.stack.recordReflexOutcome({ ...scope, targetId: 15, ruleId: 'idle_pickup', id: 'mc.move', tier: AUTONOMY_TIERS.IDLE_AUTONOMY, status: 'blocked', reason: 'no_path' });
  assert.deepEqual([c2.reflex.stack.isDropBackedOff({ ...scope, dropId: 16 }), c2.reflex.stack.isDropBackedOff(scope)], [false, true]);
  c2.metrics.recordBackoffSuppression({ reason: 'vital_exit_backoff' });
  assert.deepEqual(c2.metricsSnapshot().smoothness.reflex.backoff_reasons, { idle_pickup_backoff: 1, vital_exit_backoff: 1 });

  // 5. Waiting reservation settles on stop/targeted/epoch/disconnect/expiry; combat reflex yields dry lease.
  for (const mode of ['stop', 'targeted', 'epoch', 'disconnect', 'expiry']) {
    let starts = 0;
    const { core: rc } = await makeDaemon(t, { reflexAdmissionWaitMs: 0, bodyReservationMs: mode === 'expiry' ? 25 : 2000, runner: { start() { starts++; throw new Error('no'); } } });
    const hold = rc.arbiter.acquire('reflex', rc.epoch, AUTONOMY_TIERS.BODY_MAINTENANCE, { nonPreemptible: true });
    const waiting = await rc.call('run_script', { request_id: 'res-' + mode, code: 'return 1;' });
    assert.equal(waiting.phase, 'waiting_for_body');
    const job = rc.active;
    if (mode === 'stop') await rc.call('stop');
    if (mode === 'targeted') { await rc.call('stop', { job_id: job.id }); assert.equal(rc.arbiter.lease, hold); }
    if (mode === 'epoch') rc.bumpEpoch('dimension');
    if (mode === 'disconnect') await rc.call('disconnect');
    const receipt = await job.done;
    rc.arbiter.release(hold);
    assert.deepEqual([receipt.state, receipt.error.code, starts], [mode === 'expiry' ? 'error' : 'stopped', mode === 'expiry' ? E.TIMEOUT : mode === 'epoch' ? E.EPOCH_STALE : E.INTERRUPTED, 0], mode);
  }

  const b3 = makeBodyStub(), entered3 = Promise.withResolvers(), { core: c3 } = await makeDaemon(t, { body: b3, reflexAdmissionWaitMs: 10 });
  b3.execute = (_id, _args, ctx) => { ctx.mutationRecord.markInput(); entered3.resolve(ctx); return onAbortPromise(ctx, (res) => res({ status: 'blocked', reason: 'interrupted', effects: 'confirmed' })); };
  const comb = c3.runReflex({ epoch: c3.epoch, stopGeneration: c3.stopLatch.stopGeneration, tier: AUTONOMY_TIERS.COMBAT_DEFENSE, id: 'mc.attack', args: { target: 'zombie' } });
  const combCtx = await entered3.promise;
  const w3 = await c3.call('run_script', { request_id: 'after-combat', code: 'return 11;' });
  assert.equal(w3.phase, 'waiting_for_body');
  await comb;
  assert.equal(combCtx.signal.aborted, true);
  assert.equal((await c3.jobs.get(w3.job_id).done).returned, 11);
});

test('profile hints, anchor lifecycle, keepItems forwarding, lean status, and RuntimeStateTracker delta/deadband/anchors', async (t) => {
  const body = makeBodyStub({ inventory: { oak_planks: 8 } });
  const policies = [];
  body.setAutonomyPolicy = (p) => policies.push(p);
  const origExec = body.execute.bind(body);
  body.execute = async (id, args, ctx) => (id === 'mc.use' && args?.via === 'block'
    ? { status: 'ok', confirmed: 1, workAnchor: { x: 30, y: 64, z: 10 }, effects: FX.CONFIRMED }
    : origExec(id, args, ctx));
  const baseAnchor = { x: 7, y: 64, z: -4, dimension: 'overworld', radius: 24 };
  const home = { x: 2, y: 65, z: 3, dimension: 'overworld' };
  const lastDeathHint = { pos: { x: 9, y: 68, z: -11 }, dimension: 'the_nether', at: 200, source: 'respawn_packet', hintOnly: true };
  let hasDeathHint = false;
  const origSnap = body.snapshot.bind(body);
  body.snapshot = () => ({ ...origSnap(), ...(hasDeathHint && { lastDeathHint }) });

  const { core } = await makeDaemon(t, {
    body, autoConnect: false, desktopCompact: true,
    profiles: new Map([
      ['alpha', { name: 'alpha', baseAnchor, allowAutoDrop: false, keepItems: ['torch', 'water_bucket'] }],
      ['beta', { name: 'beta', baseAnchor, home, allowAutoDrop: true, keepItems: ['bread'] }],
    ]),
  });

  const conn = await core.call('connect', { profile: 'alpha' });
  assert.equal(conn.home, null);
  assert.deepEqual(conn.baseAnchor, baseAnchor);
  assert.equal('capabilities' in (await core.call('status')), false);
  assert.equal((await core.call('status', { capabilities: true })).capabilities.length, SCRIPT_CAPABILITIES.length);
  assert.equal(policies.at(-1).allowAutoDrop, false);

  hasDeathHint = true;
  assert.deepEqual((await core.call('status')).lastDeathHint, lastDeathHint);
  const job = await core.call('run_script', {
    request_id: 'hints-anchor',
    code: 'await mc.use({via:"block",aim:{pos:{x:30,y:63,z:10},normal:{x:0,y:1,z:0}},want:{block:"oak_planks"}}); return await mc.observe({what:"state"});',
  });
  assert.deepEqual(job.returned.lastDeathHint, lastDeathHint);
  assert.deepEqual(core.reflex.getAnchor('work').pos, { x: 30, y: 64, z: 10 });

  const tArm = Date.now();
  const baseArgs = { pos: { x: 50, y: 64, z: 10 }, epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration, profile: 'alpha', dimension: 'overworld' };
  core.reflex.stack.evaluatePostThreatReturn({ ...baseArgs, sampleAt: tArm, inThreat: true });
  assert.equal(core.reflex.stack.evaluatePostThreatReturn({ ...baseArgs, sampleAt: tArm + 2000, inThreat: false, threatClearedAt: tArm })?.ruleId, 'post_threat_return');
  await core.call('stop');
  assert.equal(core.metricsSnapshot().smoothness.reflex.leash_returns.cancelled, 1);

  assert.equal((await core.call('disconnect')).lastDeathHint, undefined);
  hasDeathHint = false;
  const connBeta = await core.call('connect', { profile: 'beta' });
  assert.deepEqual(connBeta.home, home);
  assert.equal(connBeta.baseAnchor, undefined);

  const pt = new RuntimeStateTracker();
  const base = { position: { dimension: 'overworld', pos: { x: 0, y: 64.1, z: 0 }, yaw: 0.1, pitch: 0 }, vitals: { health: 20, food: 20 }, nearby: [{ name: '<Alice>', type: 'player', pos: { x: 2, y: 64, z: 0 } }] };
  const full = pt.render(base);
  assert.match(full, /&lt;Alice&gt;/);
  assert.equal(pt.render(base), full);
  assert.match(pt.render(base, { baseRev: 1 }), /^<runtime_state[^>]*rev="1" base_rev="1"\/>$/);
  assert.doesNotMatch(pt.render({ ...base, position: { ...base.position, pos: { x: 0.45, y: 64.1, z: 0 } } }, { baseRev: 1 }), /<position>/);
  assert.match(pt.render({ ...base, position: { ...base.position, pos: { x: 0.65, y: 64.1, z: 0 } } }, { baseRev: 1 }), /<position>/);
  pt.render({ ...base, position: { ...base.position, pos: { x: 0.65, y: 64.1, z: 0 }, yaw: 3.13 } }, { baseRev: 2 });
  assert.doesNotMatch(pt.render({ ...base, position: { ...base.position, pos: { x: 0.65, y: 64.1, z: 0 }, yaw: -3.13 } }, { baseRev: 3 }), /<position>/);
  assert.match(pt.render({ ...base, position: { ...base.position, pos: { x: 0.65, y: 63.99, z: 0 }, yaw: 3.13 } }, { baseRev: 3 }), /<position>/);

  const ct = new RuntimeStateTracker({ desktopCompact: true });
  let anchorRev = 0;
  const fullIdx = [];
  for (let i = 0; i < 19; i++) {
    const r = ct.render({ position: { dimension: 'overworld', pos: { x: i * 2, y: 64, z: 0 }, yaw: 0, pitch: 0 }, vitals: { health: 20, food: 20 }, inventory: { dirt: i + 1 }, nearby: [] }, anchorRev ? { baseRev: anchorRev } : {});
    if (!/\bbase_rev=/.test(r)) { fullIdx.push(i); anchorRev = Number(r.match(/\brev="(\d+)"/)[1]); }
  }
  assert.deepEqual(fullIdx, [0, 9, 18]);
  ct.render({ position: null, vitals: null }, { offline: true, baseRev: anchorRev });
  assert.equal(ct.lastRenderStats.fullReason, 'offline_change');
  ct.render({ position: null, vitals: null }, { epoch: 2, offline: true, baseRev: anchorRev });
  assert.equal(ct.lastRenderStats.fullReason, 'epoch');
  assert.match(ct.render({ position: { dimension: 'overworld', pos: { x: 0, y: 64, z: 0 }, yaw: 0, pitch: 0 }, vitals: { health: 5, food: 20 } }, { epoch: 2, offline: false, baseRev: ct.anchorRev, keepalive: true }), /"hp":5/);
});

test('EventLog cursors, eviction, wakeFilter, failed Tier-1 recovery (V7.1 #9), MF-3 idempotency, auto-dedup, and bounded retention', async (t) => {
  const log = new EventLog({ capacity: 4, clock: () => 1 });
  const qData = { text: 'a', meta: { tag: 'orig' } };
  const q1 = log.append('query', qData);
  qData.text = 'mutated';
  qData.meta.tag = 'mutated';
  assert.equal(Object.isFrozen(q1), true);
  assert.equal(q1.text, 'a');
  assert.equal(q1.meta.tag, 'orig');
  assert.equal(log.markQueryLocalAcked(q1.seq, 'ok', { answered: true }), true);
  assert.equal(q1.local_acked, undefined, 'copy-on-write ack must not mutate previously returned event');
  assert.equal(log.isQueryLocalAcked(q1.seq), true);
  log.clearQueryLocalAcked(q1.seq);
  log.append('low_health', { text: 'h' }, { noise: true, foldKey: 'low' });
  log.append('low_health', { text: 'h' }, { noise: true, foldKey: 'low' });
  assert.equal(log.folded, 1);
  assert.equal(log.read().gap, false);
  log.append('death');
  log.append('job_finished', { job_id: 'j1' });
  log.append('query', { text: 'b' });
  const replay = log.read(0);
  assert.equal(replay.events[0].event_id, q1.event_id);
  assert.equal(replay.gap, true);
  assert.equal(replay.dropped, 1);
  const ac = new AbortController();
  const w = log.waitForEvents({ after: log.seq, signal: ac.signal });
  ac.abort();
  await assert.rejects(w, { code: E.INTERRUPTED });

  const restarted = new EventLog({ clock: () => 1 });
  assert.deepEqual(await restarted.waitForEvents({ after: 50, waitS: 5 }), { events: [], next_cursor: 0, gap: true, dropped: 0 });
  const qEv = restarted.append('query', { username: 'Owner', text: 'where?', role: 'owner', local_acked: true, local_answer_pending: true });
  assert.equal(restarted.clearPendingLocalAnswers(), 1);
  const r1 = restarted.read(0, 50, { attentionFilter: isAttentionEvent });
  assert.equal(r1.events.length, 1);
  assert.equal(restarted.clearQueryLocalAcked(qEv.seq), false);
  assert.equal(restarted.read(r1.next_cursor, 50, { attentionFilter: isAttentionEvent }).events.length, 0);

  const bounded = new EventLog({ capacity: 150, clock: () => 1 });
  for (let i = 0; i < 75; i++) { bounded.append('query', { i }); bounded.append('low_health', { i }, { noise: true }); }
  for (let i = 0; i < 70; i++) bounded.append('query', { extra: i });
  assert.ok(bounded.evictedRanges.length <= 64);

  // V7.1 #9: failed async Tier-1 fast-answer & epoch bump never lose query on attention cursor.
  const body = makeBodyStub();
  const { core } = await makeDaemon(t, { body, owners: new OwnerRegistry({ owners: ['Alex'] }), syncWaitMs: 5000 });
  const send1 = Promise.withResolvers();
  body.chat = () => send1.promise;
  const curA = core.events.seq;
  body.playerChat('Alex', '在吗？');
  const pA1 = await core.call('get_events', { after: curA, wait_s: 0, wait_mode: 'attention' });
  assert.equal(pA1.events.some((e) => e.type === 'query'), false);
  send1.reject(new Error('chat drop'));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await core.call('get_events', { after: pA1.next_cursor, wait_s: 0, wait_mode: 'attention' })).events.find((e) => e.type === 'query' && e.text === '在吗？')?.local_answered, false);

  const send2 = Promise.withResolvers();
  body.chat = () => send2.promise;
  const curC = core.events.seq;
  body.playerChat('Alex', '血量多少？');
  core.bumpEpoch('respawn');
  send2.resolve();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok((await core.call('get_events', { after: curC, wait_s: 0, wait_mode: 'attention' })).events.some((e) => e.type === 'query' && e.text === '血量多少？' && e.local_answer_pending === undefined));
  body.chat = () => Promise.resolve();

  // wakeFilter wakes on respawn/ready and skips connecting/spawning; auto-dedup & bounded retention.
  const a1 = core.events.seq;
  let woke = false;
  const waitR = core.call('get_events', { after: a1, wait_s: 5 }).then((res) => { woke = true; return res; });
  await nextTick();
  core.events.append('connection', { state: 'connecting', connectionEpoch: core.epoch });
  core.events.append('connection', { state: 'spawning', connectionEpoch: core.epoch });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(woke, false);
  core.events.append('respawn', { connectionEpoch: core.epoch });
  assert.ok((await waitR).events.some((e) => e.type === 'respawn'));

  core.detach('local');
  const beforeSync = core.events.seq;
  body.playerChat('Alex', 'first');
  const [firstQ] = (await core.call('get_events', { after: beforeSync, wait_s: 0 }, { client: 'c1' })).events;
  const syncRec = await core.call('run_script', { code: "return 'payload'.repeat(20)", request_id: 'dedup-sync', processed_after: firstQ.seq }, { client: 'c1' });
  body.playerChat('Alex', 'second');
  const proof = [{ daemon_instance_id: syncRec.daemon_instance_id, job_id: syncRec.job_id, final_event_seq: syncRec.final_event_seq }];
  assert.equal((await core.call('get_events', { after: beforeSync, wait_s: 0 }, { client: 'c2', delivered: proof })).events[1].returned, syncRec.returned);
  assert.deepEqual((await core.call('get_events', { after: beforeSync, wait_s: 0 }, { client: 'c1', delivered: proof })).events.map((e) => e.text ?? e.acked), ['first', true, 'second']);
  core.detach('c1');
  assert.equal((await core.call('get_events', { after: beforeSync, wait_s: 0 }, { client: 'c1', delivered: proof })).events[1].returned, syncRec.returned);

  core.runner = { start: () => ({ done: Promise.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: 1 }), stop() {} }) };
  for (let i = 0; i < 210; i++) await core.call('run_script', { code: 'return 1', request_id: 'cap-j-' + i }, { client: 'drv' });
  assert.equal(core.jobs.size, 200);
  for (let i = 210; i < 520; i++) core.once('cap-r-' + i, 'sig-' + i, () => i);
  assert.equal(core.requests.size, 500);
  for (let i = 0; i < 520; i++) core.recordDelivery({ job_id: 'cap-d-' + i });
  assert.equal(core.deliveredJobs.size, 500);
});

test('DiagnosticLedger, ReceiptProjector, handover clock, MissionSupervisor nether bucket (V7.1 #11), and container commitment (MF-2)', async (t) => {
  const ledger = new DiagnosticLedger(260);
  ledger.add({ id: 'mc.dig', status: 'blocked', reason: 'out_of_reach', effects: 'confirmed', pos: { x: 1, y: 64, z: 0 } });
  ledger.add({ id: 'mc.dig', status: 'blocked', reason: 'out_of_reach', effects: 'confirmed', pos: { x: 2, y: 64, z: 0 } });
  assert.equal(ledger.records().length, 1);
  assert.equal(ledger.records()[0].calls, 2);
  for (let i = 0; i < 8; i++) ledger.add({ id: 'mc.use', status: 'unconfirmed', effects: 'unknown', unconfirmed: `u-${i}`, confirmed: 1, error: { code: 'CONFIRM_TIMEOUT' }, pad: 'x'.repeat(40) });
  assert.ok(ledger.omitted > 0 && /"omitted":/.test(ledger.render()));
  const tiny = new DiagnosticLedger(1);
  tiny.add({ id: 'mc.dig', effects: 'unknown' });
  assert.equal(tiny.omitted, 1);

  const first = { id: 'mc.dig', status: 'blocked', reason: 'out_of_reach', pos: { x: 4, y: 64, z: 0 } };
  const repeated = { ...first, effects: 'confirmed' };
  const unknownRow = { id: 'mc.dig', status: 'unconfirmed', reason: 'confirm_timeout', effects: 'unknown', pos: { x: 5, y: 64, z: 0 } };
  const projected = projectCompactReceipt({
    state: 'ok', effects: 'unknown', returned: { first_blocker: repeated }, body_progress: { first_blocker: first, remaining: 2 },
    stderr: [repeated, unknownRow].map((r) => JSON.stringify(r)).join('\n'), stdout: '', truncated: { stdout_chars: 0, stderr_chars: 0 },
  }, false, [repeated, unknownRow]);
  assert.deepEqual(projected.body_progress, { remaining: 2 });
  assert.deepEqual(JSON.parse(projected.stderr), unknownRow);
  const clean = projectCompactReceipt({ state: 'ok', effects: 'confirmed', stdout: '', stderr: '{"id":"mc.use","via":"block","effects":"confirmed"}', returned: { ok: true }, truncated: { stdout_chars: 0, stderr_chars: 0 } }, true);
  assert.equal('stderr' in clean || 'stdout' in clean || 'truncated' in clean, false);

  const bp = buildCompactBodyProgress(
    { confirmed: { coal: 3 }, unconfirmed: Array.from({ length: 10 }, (_, i) => i), remaining: Array.from({ length: 10 }, (_, i) => i) },
    { first_blocker: { code: 'NO_PATH' } },
  );
  assert.equal(bp.unconfirmed.count, 10);
  assert.deepEqual(summarizeProgressMetrics(bp), { confirmedUnits: 3, firstBlockerCode: 'NO_PATH', unconfirmedCount: 10 });
  assert.equal(classifyCapabilityOutcome({ status: 'ok', effects: 'confirmed' }), null);
  assert.equal(classifyCapabilityOutcome({ status: 'blocked', effects: 'confirmed', confirmed: false }).knownRejected, true);
  assert.equal(extractCapSubAction('mc.use', { via: 'block', want: { window: true } }), 'block:window');
  assert.equal(extractCapSubAction('mc.move', { route: 'safe', near: { x: 0, y: 64, z: 0 } }), 'safe:near');
  assert.equal(extractCapSubAction('mc.dig', { requireDrops: true, collect: true }), 'require_drops:collect');
  assert.deepEqual(normalizeReconnectConfig(true), { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 5000 });
  assert.equal(normalizeReconnectConfig({ maxAttempts: 0 }), null);

  let now = 300;
  t.mock.method(performance, 'now', () => now);
  const bHand = makeBodyStub(), controls = Promise.withResolvers(), { runner: rHand, launched: lHand } = makeControlledRunner();
  bHand.stopControls = () => controls.promise;
  const { core: cHand } = await makeDaemon(t, { body: bHand, runner: rHand });
  t.after(() => controls.resolve(true));
  const f1 = cHand.call('run_script', { code: 'stage', request_id: 'hand-1' }), cleanup = cHand.arbiter.revoke(cHand.active.lease);
  lHand[0].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  assert.equal((await f1).state, 'ok');
  now += 200;
  await assert.rejects(cHand.call('run_script', { code: 'busy', request_id: 'hand-busy' }), { code: E.BODY_BUSY });
  assert.equal(cHand.metricsSnapshot().smoothness.handover_gap_ms.calls, 0);
  controls.resolve(true);
  await cleanup;
  now += 9;
  const f2 = cHand.call('run_script', { code: 'next', request_id: 'hand-2' });
  lHand[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await f2;
  assert.equal(cHand.metricsSnapshot().smoothness.handover_gap_ms.avg_ms, 9);

  const store = new MemoryStore({ dir: withTempDir(t, 'gvo-ms-') });
  await store.load({ worldKey: 'nether-test', profile: 'local' });
  const sup = new MissionSupervisor({
    getRunner: () => ({ async run() { return { state: 'ok', effects: FX.CONFIRMED, api_calls: 1, returned: { status: 'partial', playbook: 'gather', reason: 'unreachable_cluster', remaining: 4, confirmed: { obtained: 0 }, bookState: { failedClusters: ['12,64,-8'] } } }; } }),
    getBody: () => ({ epoch: 7, worldQuery: () => ({ sectionRev: 42 }), snapshot: () => ({ dimension: 'the_nether', pos: { x: 10, y: 64, z: 10 }, inventory: {}, health: 20, food: 20 }) }),
    getMemoryStore: () => store, getWorldKey: () => 'nether-test', stallThreshold: 2, maxSegments: 2,
  });
  await sup.start({ mode: 'playbook', playbook: 'gather', params: { item: 'quartz', target: 4 } }, { dispatchCapability: async () => ({}) }).done;
  assert.deepEqual([sup._getActiveFailedClusters('the_nether'), sup._getActiveFailedClusters('overworld')], [['12,64,-8'], []]);
  assert.ok(Object.values(store.worldGet({ worldKey: 'nether-test' }).stalls).some((s) => s.worldRevBucket === 10));

  const mf2Store = new MemoryStore({ dir: withTempDir(t, 'gvo-mf2-') });
  const { body: bWin, core: cWin } = await makeDaemon(t, { runner: new ScriptRunner({ overrideDir: null }), memoryStore: mf2Store });
  const ow = await cWin.call('memory', { action: 'commitments', op: 'add', player: 'Alice', role: 'owner', item: 'iron_ingot', count: 4, pos: { x: 10, y: 64, z: 10 }, dimension: 'overworld', containerKey: 'overworld|10,64,10' });
  const neth = await cWin.call('memory', { action: 'commitments', op: 'add', player: 'Bob', role: 'owner', item: 'iron_ingot', count: 4, pos: { x: 10, y: 64, z: 10 }, containerKey: 'the_nether|10,64,10' });
  const containerWin = { id: 3, type: 'minecraft:generic_9x3', inventoryStart: 27, slots: Array(63).fill(null), selectedItem: null }, containerSlots = Array(27).fill(null), playerSlots = new Map([[9, { name: 'iron_ingot', count: 6, type: 265, itemId: 265 }]]);
  const fakeDriver = {
    epoch: 1, data: { itemsByName: { iron_ingot: { stackSize: 64 } } }, inventoryWindow: windowTransportMethods.inventoryWindow,
    ledger: { seq: 1, windowGeneration: 7, inventoryStateStale: false, current: { id: 3, window: containerWin, containerSlots, cursor: null }, item: (i) => playerSlots.get(i) ?? null },
    session: { bot: { currentWindow: containerWin, inventory: { id: 0 }, game: { dimension: 'overworld' }, clickWindow: async () => {} }, ended: false, slotReceipt: 1, lastOpenedContainer: { epoch: 1, dimension: 'overworld', pos: { x: 10, y: 64, z: 10 }, windowId: 3, generation: 7 } },
    inventoryEvidence: async (_s, pred) => Boolean(pred()), inventoryReady: async () => true,
    operation: async (_c, fn) => fn(deriveOperationContext({ bot: fakeDriver.session.bot, epoch: 1, signal: new AbortController().signal, guard: () => {}, wait: (p) => p, mutationRecord: createMutationRecord() })),
    moveInventoryStack: async (_s, from, to, n, src) => { const rem = src.count - n; if (from < 27) containerSlots[from] = rem > 0 ? { ...src, count: rem } : null; else if (rem > 0) playerSlots.set(9 + from - 27, { ...src, count: rem }); else playerSlots.delete(9 + from - 27); if (to < 27) containerSlots[to] = { ...src, count: (containerSlots[to]?.count ?? 0) + n }; fakeDriver.session.slotReceipt++; },
  };
  const winReceipt = await executeWindow(fakeDriver, { action: 'move', from: 27, to: 0, count: 4, windowId: 3, generation: 7 }, {});
  assert.deepEqual(winReceipt.containerDelta, { iron_ingot: 4 });
  const origWinExec = bWin.execute.bind(bWin);
  bWin.execute = async (cap, args, ctx) => (cap === 'mc.window' ? winReceipt : origWinExec(cap, args, ctx));
  assert.equal((await cWin.call('run_script', { request_id: 'mf2-run', code: 'return await mc.window({action:"move",from:27,to:0,count:4,windowId:3,generation:7});' })).state, 'ok');
  const listed = await cWin.call('memory', { action: 'commitments', op: 'list' });
  assert.deepEqual([listed.commitments.find((c) => c.id === ow.id)?.status, listed.commitments.find((c) => c.id === neth.id)?.status], ['fulfilled', 'open']);
  await cWin.close();
  await mf2Store.flush?.();
  await store.flush?.();
});

test('PrivateHttpServer: loopback auth, exclusive bind, challenge/attach, /call, /metrics, and /detach', async (t) => {
  const { core } = await makeDaemon(t, { autoConnect: false });
  const secret = randomBytes(32).toString('hex');
  assert.throws(() => new PrivateHttpServer({ core, secret, host: '0.0.0.0' }), /loopback/);
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();
  t.after(() => server.close());
  await assert.rejects(new PrivateHttpServer({ core, secret, port: server.port }).listen(), { code: 'EADDRINUSE' });

  const post = (path, body, headers = {}) => fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const clientNonce = randomBytes(32).toString('hex');
  const handshake = { protocol_version: PROTOCOL_VERSION, api_version: API_VERSION, client_nonce: clientNonce };
  assert.equal((await post('/challenge', handshake, { Origin: 'https://outside.invalid' })).status, 403);
  assert.equal((await post('/call', { name: 'status' })).status, 403);
  assert.equal((await post('/challenge', 'not-json')).status, 400);
  assert.equal((await post('/challenge', { ...handshake, api_version: '0.0.0' })).status, 409);

  const chA = await (await post('/challenge', handshake)).json();
  const chB = await (await post('/challenge', handshake)).json();
  assert.notEqual(chA.server_nonce, chB.server_nonce);
  const mkProof = (role) => createHmac('sha256', secret).update([role, clientNonce, chA.server_nonce, PROTOCOL_VERSION, API_VERSION].join(':')).digest('hex');
  assert.equal(chA.proof, mkProof('server'));

  const authReq = { ...handshake, server_nonce: chA.server_nonce, proof: mkProof('client') };
  const attachRes = await post('/attach', authReq);
  assert.equal(attachRes.status, 200);
  const token = attachRes.headers.get('x-gemini-session');
  assert.ok(token);
  assert.equal((await post('/attach', authReq)).status, 403);

  const authHeader = { Authorization: `Bearer ${token}` };
  assert.equal((await post('/unknown', {}, authHeader)).status, 400);
  assert.equal((await post('/call', { name: 'status', args: {}, _delivered_query_seqs: [-1] }, authHeader)).status, 400);
  assert.equal((await (await post('/call', { name: 'status', args: {}, _desktop_compact: true }, authHeader)).json()).state, C.OFFLINE);
  assert.equal((await (await post('/metrics', { format: 'json', _stdio_metrics: { chars: 120 } }, authHeader)).json()).connection.state, C.OFFLINE);
  assert.equal((await (await post('/metrics', { format: 'markdown' }, authHeader)).json()).format, 'markdown');
  assert.equal((await post('/metrics', { format: 'xml' }, authHeader)).status, 400);
  assert.equal((await post('/detach', {}, authHeader)).status, 200);
  assert.equal((await post('/call', { name: 'status', args: {} }, authHeader)).status, 403);
});
