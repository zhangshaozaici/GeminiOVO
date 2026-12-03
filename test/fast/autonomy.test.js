import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { AUTONOMY_TIERS, AutonomyStack, StopLatch } from '../../dist/body/autonomy-stack.js';
import { ReflexScheduler } from '../../dist/body/reflex-scheduler.js';
import { BodyPort } from '../../dist/body/body-port-base.js';
import { MineflayerAdapter } from '../../dist/body/mineflayer-adapter.js';
import { ActionArbiter } from '../../dist/daemon/action-arbiter.js';

test('fall-water is a literal host opt-in, including when policy is set before connecting', async () => {
  const driver = Object.assign(new EventEmitter(), {
    setAutonomyPolicy(p) { this.policy = p; }, connect() {}, disconnect() {},
  });
  const body = new MineflayerAdapter({ createDriver: () => driver });
  const stack = new AutonomyStack();
  assert.equal(body.fallWaterReflex, false);
  assert.equal(stack.fallWaterReflex, false);
  stack.setFallWaterReflex('true');
  body.setAutonomyPolicy({ fallWaterReflex: 1 });
  assert.equal(stack.fallWaterReflex, false);
  assert.equal(body.fallWaterReflex, false);
  assert.equal(new AutonomyStack({ fallWaterReflex: true }).fallWaterReflex, true);
  body.setAutonomyPolicy({ autoDefend: false, fallWaterReflex: true });
  await body.connect('local', 1);
  assert.deepEqual(driver.policy, { autoDefend: false, fallWaterReflex: true });
  body.setAutonomyPolicy({ autoDefend: true });
  assert.equal(body.fallWaterReflex, false);
  await body.disconnect();
});

test('a fall-water lease cannot compete with a script, cross a stop, or unlock a dirty body', () => {
  const body = new BodyPort(), stop = new StopLatch(), slot = new ActionArbiter(body);
  body.setEpoch(1);
  const request = { epoch: 1, stopGeneration: 0 };
  body.setAutonomyPolicy({ fallWaterReflex: true });
  assert.equal(body.tryAcquireFallWaterLease(request), null);
  body.bindFallWaterArbiter(slot, stop);
  const script = slot.acquire('script', 1);
  assert.equal(body.tryAcquireFallWaterLease(request), null);
  slot.release(script);
  body.verifier.uncertainCells.add('0,50,0');
  assert.equal(body.tryAcquireFallWaterLease(request), null);
  body.verifier.uncertainCells.clear();
  assert.equal(body.tryAcquireFallWaterLease({ ...request, epoch: 2 }), null);
  const lease = body.tryAcquireFallWaterLease(request);
  lease.guard();
  assert.throws(() => slot.acquire('other', 1), { code: 'BODY_BUSY' });
  body.setStopGeneration(stop.stop());
  assert.throws(lease.guard, { code: 'INTERRUPTED' });
  const report = { survived: true, pourConfirmed: true, cleanupConfirmed: false,
    leftoverCell: { x: 0, y: 50, z: 0, epoch: 1, dimension: 'overworld' }, effects: 'unknown' };
  lease.release(report);
  assert.deepEqual(body.lastFallWaterReport, report);
  assert.equal(slot.lease, null);
  assert.equal(slot.dirty, true);
  assert.equal(body.tryAcquireFallWaterLease({ ...request, stopGeneration: 1 }), null);
  assert.throws(() => slot.acquire('next', 1), { code: 'BODY_DIRTY' });
});

test('AutonomyStack.ensureSlotRules owns slot_* rules without legacy body_* rules and tracks retreat suppression', () => {
  const stack = new AutonomyStack({ epoch: 2 });
  stack.ensureSlotRules();
  stack.ensureSlotRules();
  const ids = stack._rules.map((r) => r.id);
  assert.equal(ids.some((id) => id.startsWith('body_')), false);
  for (const tier of Object.values(AUTONOMY_TIERS)) {
    assert.ok(ids.includes(`slot_${tier}`), `missing slot_${tier}`);
  }

  const proposals = new Map([
    [AUTONOMY_TIERS.THREAT_RESPONSE, { action: 'mc.use', args: { via: 'held', hand: 'off' }, reason: 'ranged_block' }],
  ]);
  const res = stack.evaluate({ obs: proposals, sampleAt: 1000, epoch: 2, stopGeneration: 0 });
  assert.equal(res.accepted, true);
  assert.equal(res.proposal.reason, 'ranged_block');

  const cellPos = { x: 1.2, y: 64, z: 2.8 };
  stack.recordRetreatOutcome({ route: 'wilderness', reached: false, pos: cellPos, sectionRev: 3, epoch: 2, now: 1000 });
  assert.equal(stack.isRetreatSuppressed({ x: 1.9, y: 64, z: 2.1 }, 3, 2, 2000), true);
  assert.equal(stack.isRetreatSuppressed({ x: 5.0, y: 64, z: 2.1 }, 3, 2, 2000), false);
  assert.equal(stack.isRetreatSuppressed(cellPos, 4, 2, 2000), false);
  assert.equal(stack.isRetreatSuppressed(cellPos, 3, 3, 2000), false);
  assert.equal(stack.isRetreatSuppressed(cellPos, 3, 2, 2501), false);
});

test('MineflayerAdapter relays vital_trapped and forwards Wave 2B adapter surface', async () => {
  const calls = [];
  const driver = Object.assign(new EventEmitter(), {
    setAutonomyPolicy(p) { this.policy = p; },
    async connect() {},
    async disconnect() {},
    knownContainers(radius, origin) { calls.push(['knownContainers', radius, origin]); return [{ pos: { x: 1, y: 64, z: 0 } }]; },
    bedWorks() { calls.push(['bedWorks']); return false; },
    async express(kind, opts, ctx) { calls.push(['express', kind, opts, ctx?.epoch]); return { status: 'ok', kind }; },
    async prepareJumpPlacement(op, hit) { calls.push(['prepareJumpPlacement', op?.id, hit?.pos]); return true; },
    async releaseControlKeys(opts) { calls.push(['releaseControlKeys', opts]); },
  });

  const body = new MineflayerAdapter({ createDriver: () => driver });
  const trapped = [];
  body.on('vital_trapped', (ev) => trapped.push(ev));
  await body.connect('local', 1);

  driver.emit('vital_trapped', { epoch: 1, hazard: 'drowning', oxygen: 8, pos: { x: 0, y: 60, z: 0 } });
  assert.deepEqual(trapped, [{ epoch: 1, hazard: 'drowning', oxygen: 8, pos: { x: 0, y: 60, z: 0 } }]);

  assert.equal(body.knownContainers(16, { x: 0, y: 64, z: 0 }).length, 1);
  assert.equal(body.bedWorks(), false);
  assert.deepEqual(await body.express('wave', { entityId: 7 }, { epoch: 1 }), { status: 'ok', kind: 'wave' });
  assert.equal(await body.prepareJumpPlacement({ id: 'op1' }, { pos: { x: 1, y: 64, z: 0 } }), true);
  await body.releaseControlKeys({ abortDig: true });
  assert.deepEqual(calls.map((c) => c[0]), ['knownContainers', 'bedWorks', 'express', 'prepareJumpPlacement', 'releaseControlKeys']);
  assert.deepEqual(calls[4][1], { abortDig: true });
  await body.disconnect();
});

test('Stream F Red: ReflexScheduler exposes readinessState/snapshot across death/respawn and forwards preempted outcome cleanly', () => {
  const latch = new StopLatch();
  const scheduler = new ReflexScheduler(1, { stopLatch: latch });
  assert.equal(typeof scheduler.readinessState, 'function');
  assert.equal(typeof scheduler.snapshot, 'function');
  assert.equal(scheduler.readinessState(), 'available');

  scheduler.setEpoch(2, 'respawn');
  assert.equal(scheduler.readinessState(), 'recovering');
  assert.equal(scheduler.snapshot().readinessState, 'recovering');
  assert.equal(scheduler.halted, false);

  const pre = scheduler.recordReflexOutcome({
    action: 'mc.move',
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    status: 'interrupted',
    preempted: true,
    pos: { x: 0.5, y: 64, z: 0.5 },
    now: 1000,
    args: { awayFrom: { x: 5, y: 64, z: 0 }, route: 'wilderness' },
  });
  assert.equal(pre.preempted, true);
  assert.equal(scheduler.stack.isRetreatSuppressed({ x: 0.5, y: 64, z: 0.5 }, 0, 2, 1100), false);
});
