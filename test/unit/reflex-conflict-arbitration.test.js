import test from 'node:test';
import assert from 'node:assert/strict';

import { AUTONOMY_TIERS as T, CONNECTION_STATES as C, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../dist/contracts/index.js';
import { OwnerRegistry } from '../../dist/policy/index.js';
import { ActionArbiter, REVOKE_REASONS } from '../../dist/daemon/action-arbiter.js';
import { DaemonCore } from '../../dist/daemon/daemon-core.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { AutonomyStack } from '../../dist/body/autonomy-stack.js';
import { BackoffLedger } from '../../dist/body/autonomy/backoff-ledger.js';

const pt = (x, y = 64, z = 0) => ({ x, y, z });

test('Track B1: parseReflexProposal preserves reason; non-emergency Tier 20 respects 1500ms suspend cooldown without thrashing Tier 50', async (t) => {
  const body = new FakeBodyAdapter({ position: pt(0.5, 64, 0.5) });
  body.connect('local', 1);
  let moveCalls = 0;
  body.execute = async (id) => {
    if (id === 'mc.move') moveCalls++;
    return { status: 'ok', effects: FX.CONFIRMED };
  };
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    runner: { run: async () => ({ ok: true }) },
    tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false,
  });
  t.after(async () => core.close());
  core.state = C.READY;
  core.epoch = 1;

  const parsed = core.reflexOrchestrator.parseReflexProposal({
    kind: 'autonomy_proposal',
    epoch: 1, stopGeneration: 0, sampleAt: Date.now(),
    tier: T.COMBAT_DEFENSE, id: 'mc.attack',
    args: { entityId: 9, target: 'creeper', radius: 12 },
    reason: 'creeper_fuse', targetId: 9,
  });
  assert.equal(parsed?.reason, 'creeper_fuse', 'parseReflexProposal must preserve reason');

  // Foreground Tier 50 job active; non-emergency Tier 20 retreat runs once, resumes fg, then a second non-emergency Tier 20
  // within 1500ms must be throttled by NON_FATAL_SUSPEND_COOLDOWN_MS instead of 100ms thrashing.
  const fgLease = core.arbiter.acquire('fg-1', 1, T.COGNITIVE_TASK, { action: 'script' });
  core.execState.active = { id: 'fg-1', lease: fgLease, stopping: false, cancel: () => {} };
  const t20 = {
    kind: 'autonomy_proposal',
    epoch: 1, stopGeneration: 0, sampleAt: Date.now(),
    tier: T.THREAT_RESPONSE, id: 'mc.move', ruleId: 'slot_20',
    urgent: true, reason: 'break_contact',
    args: { awayFrom: pt(5, 64, 0), distance: 6, route: 'safe', maxBreak: 0, maxPlace: 0 },
  };
  await core.reflexOrchestrator.runReflex(t20);
  assert.equal(moveCalls, 1);
  assert.equal(core.arbiter.lease, fgLease, 'foreground lease must be resumed after Tier 20');
  // Immediate second non-emergency Tier 20 break_contact must be suppressed by cooldown!
  await core.reflexOrchestrator.runReflex({ ...t20, sampleAt: Date.now() + 50 });
  assert.equal(moveCalls, 1, 'second non-emergency Tier 20 break_contact within 1500ms must not re-suspend foreground');
});

test('Track B2: _isForegroundReserved excludes Tier 10-40 reflexes; arbiter.resume declines transiently busy without killing pausedLease', () => {
  const body = new FakeBodyAdapter({ position: pt(0.5, 64, 0.5) });
  body.connect('local', 1);
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    runner: { run: async () => ({ ok: true }) },
    tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false,
  });
  core.state = C.READY;
  core.epoch = 1;

  // Tier 20 reflex lease must NOT make _isForegroundReserved() true
  const refLease = core.arbiter.acquire('reflex', 1, T.THREAT_RESPONSE, { action: 'mc.move' });
  assert.equal(core._isForegroundReserved(), false, 'Tier 20 reflex must not be classified as foreground Tier 50');
  core.arbiter.release(refLease);

  // arbiter.resume when another lease is transiently active must decline WITHOUT aborting pausedLease
  const fgLease = core.arbiter.acquire('fg-2', 1, T.COGNITIVE_TASK, { action: 'script' });
  core.arbiter.lease = null;
  core.arbiter.pausedLease = fgLease;
  core.arbiter.lease = core.arbiter.acquire('reflex', 1, T.THREAT_RESPONSE, { action: 'mc.move' });
  const resumed = core.arbiter.resume(fgLease);
  assert.equal(resumed, false);
  assert.equal(fgLease.signal.aborted, false, 'transient busy resume must NOT kill pausedLease');
  assert.equal(core.arbiter.pausedLease, fgLease, 'pausedLease must stay intact until active lease finishes');
  core.close();
});

test('Track B3: AutonomyStack COMBAT_DEFENSE backoff stops line_of_fire_blocked spam, preserves maxBreak/maxPlace=0 on wilderness retreat, and allows milk/potion at full food', () => {
  const stack = new AutonomyStack();
  stack.ensureSlotRules();
  stack.setEpoch(1);

  // 1. Record blocked COMBAT_DEFENSE (line_of_fire_blocked) -> must back off same target at same sectionRev
  const rec = stack.recordReflexOutcome({
    epoch: 1, stopGeneration: 0, tier: T.COMBAT_DEFENSE, id: 'mc.attack',
    status: 'blocked', reason: 'line_of_fire_blocked', targetId: 77,
    localSectionRev: 5, now: 1000,
  });
  assert.equal(rec.recorded, true, 'COMBAT_DEFENSE blocked outcome must be recorded for backoff');

  const obsAtk = new Map();
  obsAtk.set(T.COMBAT_DEFENSE, {
    id: 'mc.attack', args: { entityId: 77, target: 'skeleton', mode: 'auto', radius: 12 },
    targetId: 77, target: 'skeleton', reason: 'ranged_rush',
  });
  obsAtk.pos = pt(0.5, 64, 0);
  obsAtk.localSectionRev = 5;
  obsAtk.threatSample = {
    hp: 20, food: 20, armor: 10, pos: pt(0.5, 64, 0),
    threats: [{ id: 77, name: 'skeleton', pos: pt(12, 64, 0), hasLineOfSight: true, rangedLos: true }],
    damageWindow: { windowMs: 10000, totalLoss: 0, lastDamageAt: null, events: [] },
  };
  const evBackedOff = stack.evaluate({ obs: obsAtk, epoch: 1, stopGeneration: 0, sampleAt: 1500 });
  assert.equal(evBackedOff.accepted, false, 'same target with line_of_fire_blocked at same sectionRev must back off');

  // 2. Tier 40 milk_bucket / potion at food=20 must NOT be rejected as food_full
  const obsMilk = new Map();
  obsMilk.set(T.BODY_MAINTENANCE, {
    id: 'mc.use', args: { via: 'held', gesture: 'hold', held: 'milk_bucket', holdMs: 1800 },
    ruleId: 'reflex_drink_milk', urgent: true, reason: 'cure_wither',
  });
  obsMilk.pos = pt(0.5, 64, 0);
  obsMilk.threatSample = { hp: 16, food: 20, armor: 10, pos: pt(0.5, 64, 0), threats: [] };
  const evMilk = stack.evaluate({ obs: obsMilk, epoch: 1, stopGeneration: 0, sampleAt: 2000 });
  assert.equal(evMilk.accepted, true, 'milk_bucket at food=20 must not be rejected as food_full');

  // 3. retreat_blocked_backoff upgrading safe -> wilderness must NOT delete explicit maxBreak:0/maxPlace:0
  stack.recordReflexOutcome({
    epoch: 1, stopGeneration: 0, tier: T.THREAT_RESPONSE, id: 'mc.move',
    status: 'blocked', reason: 'no_path', route: 'safe', reached: false,
    pos: pt(0.5, 64, 0.5), localSectionRev: 9, now: 3000,
  });
  const obsRetreat = new Map();
  obsRetreat.set(T.THREAT_RESPONSE, {
    id: 'mc.move',
    args: { awayFrom: pt(3, 64, 0), distance: 8, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 3000 },
    urgent: true, reason: 'low_hp',
  });
  obsRetreat.pos = pt(0.5, 64, 0.5);
  obsRetreat.localSectionRev = 9;
  obsRetreat.threatSample = {
    hp: 6, food: 20, armor: 0, pos: pt(0.5, 64, 0.5),
    threats: [{ id: 88, name: 'zombie', pos: pt(3, 64, 0), hasLineOfSight: true }],
    damageWindow: { windowMs: 10000, totalLoss: 6, lastDamageAt: 2900, events: [{ at: 2900, amount: 6 }] },
  };
  const evRetreat = stack.evaluate({ obs: obsRetreat, epoch: 1, stopGeneration: 0, sampleAt: 3100 });
  assert.equal(evRetreat.accepted, true);
  assert.equal(evRetreat.proposal?.args?.maxBreak, 0, 'wilderness retreat fallback must preserve explicit maxBreak: 0');
  assert.equal(evRetreat.proposal?.args?.maxPlace, 0, 'wilderness retreat fallback must preserve explicit maxPlace: 0');
});

test('Track B4: BackoffLedger retreatBlock survives 0.2m integer-grid-seam knockback while still unlocking at 1.0m', () => {
  const ledger = new BackoffLedger({ epoch: 1, stopLatch: { halted: false } });
  ledger.recordRetreatOutcome({ route: 'wilderness', reached: false, pos: pt(0.95, 64, 0.5), localSectionRev: 1, epoch: 1, now: 1000 });
  // 0.1m knockback crosses x=1.0 integer seam (0.95 -> 1.05) -> must STAY suppressed!
  assert.equal(ledger.isRetreatSuppressed(pt(1.05, 64, 0.5), 1, 1, 1200), true, '0.1m seam crossing must not clear retreat backoff');
  // Moving 1.0m away (0.95 -> 1.95) -> must unlock!
  assert.equal(ledger.isRetreatSuppressed(pt(1.95, 64, 0.5), 1, 1, 1200), false, '1.0m displacement must unlock retreat backoff');
});
