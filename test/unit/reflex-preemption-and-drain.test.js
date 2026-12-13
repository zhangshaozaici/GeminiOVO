import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { AUTONOMY_TIERS, EFFECT_CERTAINTY as FX, ERROR_CODES as E, ContractError } from '../../dist/contracts/index.js';
import { AutonomyStack, StopLatch } from '../../dist/body/autonomy-stack.js';
import { DamageWindowTracker } from '../../dist/body/world-query/threat-sample.js';
import { rankThreats, buildCombatSnapshot } from '../../dist/body/combat/targeting.js';
import { applyReflexDefensePlan } from '../../dist/body/reflex/reflex-defense-plan.js';
import { createDig763Controller } from '../../dist/body/protocol/dig-763.js';
import { createMutationRecord } from '../../dist/body/action-txn.js';
import { PlacementVerifier } from '../../dist/body/placement-verifier.js';
import { executeDig } from '../../dist/body/navigation/executor-edits.js';
import { ActionArbiter, REVOKE_REASONS } from '../../dist/daemon/action-arbiter.js';
import { ReflexOrchestrator } from '../../dist/daemon/reflex-orchestrator.js';
import { runReservedJobExecution } from '../../dist/daemon/queue-execution.js';
import { ScriptRunner } from '../../dist/runner/index.js';

function makeFakeBodyForArbiter(extra = {}) {
  const calls = [];
  const body = Object.assign(new EventEmitter(), {
    epoch: 1,
    dimension: () => 'overworld',
    authoritativeInventorySeq: () => 0,
    authoritativeCount: () => 0,
    observedBlock: () => ({ name: 'stone', stateId: 1, properties: {} }),
    releaseControlKeys: (opts = {}) => {
      calls.push({ kind: 'releaseControlKeys', opts, at: performance.now() });
      return true;
    },
    stopControls: () => {
      calls.push({ kind: 'stopControls', at: performance.now() });
      return true;
    },
    ...extra,
  });
  return { body, calls };
}

test('Wave 1.1a: non-combat environmental damage does not inflate hostileLoss or trigger foreground combat preemption from distant >16m un-raycasted mob', () => {
  const tracker = new DamageWindowTracker();
  tracker.recordSample(20, 0, 1000);
  tracker.recordSample(17, 0, 1100, null, 'fall');
  tracker.recordSample(15, 0, 1200, null, 'in_wall');
  const snap = tracker.snapshot(1250);
  assert.equal(snap.totalLoss, 5);
  assert.equal(snap.hostileLoss, 0, 'fall and in_wall must not be counted in hostileLoss');
  assert.equal(snap.lastHostileDamageAt, null, 'non-combat damage must not set lastHostileDamageAt');

  // Distant >16m mob without sight sample must NOT default to los=true
  const farSkeleton = { id: 101, name: 'skeleton', pos: { x: 18, y: 64, z: 0 } };
  const combatSnap = buildCombatSnapshot({
    hp: 8,
    food: 16,
    pos: { x: 0, y: 64, z: 0 },
    damageWindow: snap,
    rawThreats: [farSkeleton],
    now: 1250,
  });
  assert.equal(combatSnap.contacts[0].los, false, 'un-raycasted distant mob must not assume los=true');
  assert.equal(combatSnap.contacts[0].losKnown, false, 'un-raycasted distant mob must mark losKnown=false');

  // AutonomyStack with foregroundActive=true must NOT synthesize combat_escape_encounter on fall damage + distant un-raycasted mob
  const stack = new AutonomyStack();
  const evalRes = stack.evaluate({
    epoch: stack.epoch ?? 0,
    stopGeneration: stack.stopGeneration ?? 0,
    sampleAt: 1250,
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
    foregroundActive: true,
    obs: {
      pos: { x: 0, y: 64, z: 0 },
      foregroundActive: true,
      threatSample: {
        sampleAt: 1250,
        pos: { x: 0, y: 64, z: 0 },
        hp: 8,
        health: 8,
        food: 16,
        armor: 0,
        damageWindow: snap,
        threats: [farSkeleton],
        projectiles: [],
        clouds: [],
      },
    },
  });
  assert.equal(evalRes.accepted, false, `expected foreground mining NOT to be preempted, got ${JSON.stringify(evalRes.proposal)}`);
});

test('Wave 1.1b: no_target zero-output combat backoff suppresses ping-pong and non-lethal new targetId does not bypass 1500ms cooldown', async () => {
  const stack = new AutonomyStack();
  const recorded = stack.recordReflexOutcome({
    tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    id: 'mc.attack',
    args: { entityId: 501 },
    targetId: 501,
    reason: 'no_target',
    status: 'ok',
    hitsDealt: 0,
    shotsFired: 0,
    epoch: stack.epoch,
    sectionRev: 1,
    now: 2000,
  });
  assert.equal(recorded.recorded, true, 'zero-output no_target combat outcome must record a short backoff');
  assert.equal(stack.isCombatBackedOff?.({ targetKey: '501', sectionRev: 1, epoch: stack.epoch, now: 3000 }), true);
  assert.equal(stack.isCombatBackedOff?.({ targetKey: '501', sectionRev: 1, epoch: stack.epoch, now: 6000 }), false);

  // ReflexOrchestrator cooldown: after suspending for mob 501, mob 502 (ACTIVE_ENGAGEMENT, non-IMMEDIATE_LETHAL)
  // must NOT bypass NON_FATAL_SUSPEND_COOLDOWN_MS via isNewCombatTarget
  const { body } = makeFakeBodyForArbiter();
  const arbiter = new ActionArbiter(body);
  const stopLatch = new StopLatch();
  const fgLease = arbiter.acquire('job-fg', 1, AUTONOMY_TIERS.COGNITIVE_TASK);
  let suspendCount = 0;
  const origSuspend = arbiter.suspend.bind(arbiter);
  arbiter.suspend = (...args) => {
    suspendCount++;
    return origSuspend(...args);
  };
  const orchestrator = new ReflexOrchestrator({
    arbiter,
    stopLatch,
    events: { emit: () => {} },
    metrics: { recordBackoffSuppression: () => {}, recordReflex: () => {} },
    trace: { record: () => {} },
    ownerChat: { recordYield: () => {} },
    getBody: () => ({ ...body, canPreemptCombatTarget: () => ({ allowed: true, threatLevel: 'ACTIVE_ENGAGEMENT' }) }),
    getEpoch: () => 1,
    getState: () => 'ready',
    getActiveJob: () => ({ lease: fgLease, jobId: 'job-fg' }),
    isForegroundReserved: () => true,
    setHandoverSince: () => {},
    cancelJob: async () => {},
    wakeAdmissionWaiters: () => {},
    onReflexDispatch: () => {},
  });
  orchestrator._lastNonFatalSuspendAt = Date.now();
  orchestrator._lastNonFatalSuspendEpoch = 1;
  orchestrator._lastNonFatalSuspendJobId = 'job-fg';
  orchestrator._lastNonFatalSuspendTargetId = 501;

  await orchestrator.runReflex({
    tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    id: 'mc.attack',
    args: { entityId: 502, target: 'zombie', mode: 'melee' },
    targetId: 502,
    reason: 'combat_defense',
    threatLevel: 'ACTIVE_ENGAGEMENT',
    epoch: 1,
    stopGeneration: stopLatch.stopGeneration,
    sampleAt: Date.now(),
  });
  assert.equal(suspendCount, 0, 'non-lethal different targetId must not bypass 1500ms non-fatal suspend cooldown');
});

test('Wave 1.2a: MutationRecord commitAwaitingAck distinguishes STARTED vs FINISHED, supports 200ms drain, 0ms revoke abort, and clears pendingWrite on aborted_clean', async () => {
  const mr = createMutationRecord();
  assert.equal(mr.hasCommitAwaitingAck(), false);
  mr.markCommitAwaitingAck();
  assert.equal(mr.hasCommitAwaitingAck(), true);
  mr.clearCommitAwaitingAck();
  assert.equal(mr.hasCommitAwaitingAck(), false);

  // executeDig clears pendingWrite when aborted_clean + FX.CONFIRMED is thrown
  let clearWriteCalls = 0;
  let brokenCount = 0;
  const exHost = {
    t: {
      at: (p) => (p.x === 1 && p.y === 64 && p.z === 0
        ? { loaded: true, isAir: false, isReplaceable: false, isWater: false, isHazard: false, name: 'stone', stateId: 1, hardness: 1.5, diggable: true, shapes: [[0, 0, 0, 1, 1, 1]] }
        : p.y <= 63
          ? { loaded: true, isAir: false, isSolidFloor: true, name: 'stone', stateId: 1, shapes: [[0, 0, 0, 1, 1, 1]] }
          : { loaded: true, isAir: true, isReplaceable: false, isWater: false, isHazard: false, name: 'air', stateId: 0, shapes: [] }),
      clearRay: () => true,
      withoutWriteFences: () => exHost.t,
    },
    ctx: { epoch: 1, signal: new AbortController().signal, mutationRecord: mr },
    spec: { maxBreak: 4, allowWater: true },
    edits: { get broken() { return brokenCount; }, set broken(v) { brokenCount = v; } },
    bot: { entity: { onGround: true, effects: {} } },
    pose: () => ({ x: 0.5, y: 64, z: 0.5 }),
    motion: { eye: () => ({ x: 0.5, y: 65.62, z: 0.5 }), airSupply: () => 300 },
    oxygenLevel: () => 20,
    hit: () => ({ point: { x: 1, y: 64.5, z: 0.5 }, normal: { x: -1, y: 0, z: 0 } }),
    aim: async () => {},
    guard: () => {},
    authorize: () => {},
    markWrite: () => {},
    markInput: () => {},
    clearWrite: () => { clearWriteCalls++; },
    inputsSent: 0,
    host: {
      rawBlock: () => ({ name: 'stone', stateId: 1, diggable: true, hardness: 1.5 }),
      miningCost: () => 200,
      verifier: null,
      body: { epoch: 1, dimension: () => 'overworld' },
      cut: async () => {
        throw new ContractError(E.INTERRUPTED, 'clean abort', { details: { dispatch: 'sent', reason: 'aborted_clean', effects: FX.CONFIRMED } });
      },
    },
  };
  await assert.rejects(() => executeDig(exHost, { x: 1, y: 64, z: 0 }), { code: E.INTERRUPTED });
  assert.equal(clearWriteCalls, 1, 'executeDig must clearWrite on aborted_clean + FX.CONFIRMED');

  // ActionArbiter bounded soft-drain lets awaiting-ack write finish within 200ms without aborting writeController
  const { body, calls } = makeFakeBodyForArbiter();
  const arbiter = new ActionArbiter(body, { cleanupMs: 500 });
  const lease = arbiter.acquire('fg-drain', 1, AUTONOMY_TIERS.COGNITIVE_TASK);
  let writeAbortedDuringDrain = false;
  const execPromise = arbiter.execute(lease, true, async (wctx) => {
    wctx.mutationRecord.markCommitAwaitingAck();
    const h = wctx.mutationRecord.beginMutation({ kind: 'block', cellKey: '1,64,0' });
    wctx.signal.addEventListener('abort', () => { writeAbortedDuringDrain = true; }, { once: true });
    await new Promise((r) => setTimeout(r, 40));
    wctx.mutationRecord.confirmMutation(h);
    wctx.mutationRecord.clearCommitAwaitingAck();
    return { status: 'ok', effects: FX.CONFIRMED, broken: true };
  });
  await new Promise((r) => setTimeout(r, 5));
  const suspended = await arbiter.suspend(lease, { reason: REVOKE_REASONS.PREEMPTED });
  assert.equal(suspended, true);
  assert.equal(writeAbortedDuringDrain, false, 'soft-drain must not abort committed write that settles within 200ms');
  assert.equal(calls.some((c) => c.kind === 'releaseControlKeys' && c.opts?.abortDig === false), true, 'soft-drain releases move keys without abortDig');
  arbiter.resume(lease);
  const finalRes = await execPromise;
  assert.equal(finalRes.status, 'ok');
  assert.equal(finalRes.effects, FX.CONFIRMED);
  arbiter.release(lease);

  // Tier 10 / StopLatch revoke() aborts active soft-drain in 0ms (<< 200ms)
  const lease2 = arbiter.acquire('fg-drain-revoke', 1, AUTONOMY_TIERS.COGNITIVE_TASK);
  let hungResolve;
  const hungPromise = arbiter.execute(lease2, true, (wctx) => {
    wctx.mutationRecord.markCommitAwaitingAck();
    wctx.mutationRecord.beginMutation({ kind: 'block', cellKey: '2,64,0' });
    return new Promise((resolve) => {
      hungResolve = resolve;
      wctx.signal.addEventListener('abort', () => resolve({ status: 'interrupted', reason: 'aborted' }), { once: true });
    });
  }).catch(() => {});
  await new Promise((r) => setTimeout(r, 5));
  const t0 = performance.now();
  const suspendProm = arbiter.suspend(lease2, { reason: REVOKE_REASONS.PREEMPTED });
  await new Promise((r) => setTimeout(r, 10));
  await arbiter.revoke(lease2, { reason: REVOKE_REASONS.PREEMPTED });
  const elapsed = performance.now() - t0;
  await suspendProm.catch(() => false);
  await hungPromise;
  hungResolve?.();
  assert.ok(elapsed < 120, `vital revoke must interrupt soft-drain immediately, took ${elapsed.toFixed(1)}ms`);
});

test('Wave 1.2b: ActionArbiter recalculates pausedReceipt after resume when fence reconciles during pause, and preserves FX.UNKNOWN if still fenced', async (t) => {
  const blocks = new Map([['1,64,0', { name: 'stone', stateId: 1, properties: {} }]]);
  const { body } = makeFakeBodyForArbiter({
    observedBlock: (pos) => blocks.get(`${pos.x},${pos.y},${pos.z}`) ?? { name: 'air', stateId: 0, properties: {} },
  });
  const verifier = new PlacementVerifier(body, { timeoutMs: 30, digConfirmTimeoutMs: 30, uncertainTtlMs: 1000 });
  body.verifier = verifier;
  body.hasActiveWriteFence = (mr) => verifier.hasActiveWriteFence(mr);
  t.after(() => verifier.dispose());

  const arbiter = new ActionArbiter(body, { cleanupMs: 500 });
  const lease = arbiter.acquire('fg-reconcile', 1, AUTONOMY_TIERS.COGNITIVE_TASK);
  const mr = createMutationRecord();

  const execPromise = arbiter.execute(lease, true, async (wctx) => {
    try {
      await verifier.verifyDig({
        epoch: 1,
        pos: { x: 1, y: 64, z: 0 },
        prevStateId: 1,
        signal: wctx.signal,
        mutationRecord: wctx.mutationRecord,
      }, () => true);
    } catch {
      throw new ContractError(E.INTERRUPTED, 'Paused by reflex.', {
        details: { reason: 'paused_by_reflex', dispatch: 'sent', effects: FX.UNKNOWN },
      });
    }
  }, { mutationRecord: mr });

  await new Promise((r) => setTimeout(r, 10));
  await arbiter.suspend(lease, { reason: REVOKE_REASONS.PREEMPTED });
  // Server block_change arrives while paused -> live reconciliation clears fence and confirms mutation
  blocks.set('1,64,0', { name: 'air', stateId: 0, properties: {} });
  body.emit('serverBlock', { epoch: 1, pos: { x: 1, y: 64, z: 0 }, state: 'air', stateId: 0, properties: {}, dimension: 'overworld' });
  arbiter.resume(lease);
  const resumedReceipt = await execPromise;
  assert.equal(resumedReceipt.reason, 'paused_by_reflex');
  assert.equal(resumedReceipt.effects, FX.CONFIRMED, 'reconciled fence during pause must downgrade stale FX.UNKNOWN to FX.CONFIRMED');
  assert.equal(resumedReceipt.fenced, undefined);
  arbiter.release(lease);

  // If fence is STILL active on resume, FX.UNKNOWN MUST be strictly preserved
  blocks.set('2,64,0', { name: 'stone', stateId: 1, properties: {} });
  const lease2 = arbiter.acquire('fg-still-fenced', 1, AUTONOMY_TIERS.COGNITIVE_TASK);
  const mr2 = createMutationRecord();
  const execPromise2 = arbiter.execute(lease2, true, async (wctx) => {
    try {
      await verifier.verifyDig({
        epoch: 1, pos: { x: 2, y: 64, z: 0 }, prevStateId: 1, signal: wctx.signal, mutationRecord: wctx.mutationRecord,
      }, () => true);
    } catch {
      throw new ContractError(E.INTERRUPTED, 'Paused by reflex.', {
        details: { reason: 'paused_by_reflex', dispatch: 'sent', effects: FX.UNKNOWN },
      });
    }
  }, { mutationRecord: mr2 });
  await new Promise((r) => setTimeout(r, 10));
  await arbiter.suspend(lease2, { reason: REVOKE_REASONS.PREEMPTED });
  arbiter.resume(lease2);
  const stillFencedReceipt = await execPromise2;
  assert.equal(stillFencedReceipt.effects, FX.UNKNOWN, 'active unresolved fence on resume must strictly preserve FX.UNKNOWN');
});

test('Wave 1.3: gather resumes cleanly after paused_by_reflex with confirmed edits/attack.killed and shifts dead mob without re-attacking', async (t) => {
  const runner = new ScriptRunner({ wallMs: 5000, idleTimeoutMs: 3000, overrideDir: null });
  t.after(() => runner.close());

  let attackCalls = 0;
  let zombieAlive = true;
  const inv = { wooden_sword: 1 };
  const res = await runner.run(
    { playbook: 'gather', params: { entityName: 'zombie', item: 'rotten_flesh', count: 1 } },
    (id, args) => {
      if (id === 'mc.observe') {
        return { epoch: 1, dimension: 'overworld', pos: { x: 0, y: 64, z: 0 }, inventory: { ...inv } };
      }
      if (id === 'mc.find' && args.kind === 'entities') {
        return zombieAlive ? [{ id: 88, name: 'zombie', pos: { x: 2, y: 64, z: 0 } }] : [];
      }
      if (id === 'mc.find' && args.kind === 'drops') {
        return !zombieAlive && !inv.rotten_flesh ? [{ id: 89, item: 'rotten_flesh', count: 1, spawnSeq: 1, pos: { x: 2, y: 64, z: 0 } }] : [];
      }
      if (id === 'mc.attack') {
        attackCalls++;
        zombieAlive = false;
        return {
          status: 'blocked',
          reason: 'paused_by_reflex',
          effects: 'confirmed',
          dispatch: 'sent',
          killed: true,
        };
      }
      if (id === 'mc.move' && args.entityId === 89) {
        inv.rotten_flesh = 1;
        return { status: 'ok', reached: true, collected: true, obtained: 1, effects: 'confirmed', inventoryDelta: { item: 'rotten_flesh', delta: 1 } };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  );
  assert.equal(res.state, 'ok', JSON.stringify(res));
  assert.equal(res.returned?.status, 'ok', JSON.stringify(res.returned));
  assert.equal(attackCalls, 1, 'killed mob with paused_by_reflex must shift mobTargets and not re-attack');
});

test('W2-2a: persistent VITAL_RECOVERY mode blocks Tier 50 foreground admission across timeout/lease release until hysteresis recovery', () => {
  const { body } = makeFakeBodyForArbiter();
  const arbiter = new ActionArbiter(body);
  const stopLatch = new StopLatch();
  const orch = new ReflexOrchestrator({
    arbiter,
    stopLatch,
    events: { append: () => {} },
    metrics: { recordReflex: () => {}, recordBackoffSuppression: () => {} },
    trace: { record: () => {} },
    ownerChat: { handlePostCombat: () => {}, flushDeferredMoment: () => {}, observeCurrentBiome: () => {} },
    getBody: () => body,
    getEpoch: () => 1,
    getState: () => 'ready',
    getActiveJob: () => null,
    isForegroundReserved: () => false,
    setHandoverSince: () => {},
    wakeAdmissionWaiters: () => {},
    cancelJob: async () => {},
    onReflexDispatch: () => {},
    autonomyStacks: () => [],
    getCombatTrack: () => null,
    setCombatTrack: () => {},
    finalizeCombatTrack: () => {},
  });

  // Enter VITAL_RECOVERY for drowning at epoch 1
  orch.enterHazardMode({ hazard: 'drowning', epoch: 1, dimension: 'overworld', stopGeneration: 0 });
  // Even with NO active lease (simulating first mc.move escape timing out and releasing its lease),
  // Tier 50 admission must remain blocked (0 intrusions)!
  assert.equal(arbiter.lease, null);
  assert.equal(orch.bodyNeedsAdmissionWait(), true, 'VITAL_RECOVERY must block foreground admission even after lease release');
  assert.throws(
    () => arbiter.acquire('fg-observe-1', 1, AUTONOMY_TIERS.COGNITIVE_TASK),
    (err) => err?.code === E.BODY_BUSY,
    'ActionArbiter must refuse Tier 50 acquire while VITAL_RECOVERY mode is active',
  );

  // Brief 1-tick splash (not 5 ticks, low air) must NOT clear VITAL_RECOVERY
  orch.updateHazardRecovery({ epoch: 1, dimension: 'overworld', stopGeneration: 0, breathable: true, airTicks: 60, inWater: true, stable: false });
  assert.equal(orch.bodyNeedsAdmissionWait(), true, 'single unrecovered tick must not clear VITAL_RECOVERY');

  // 5 consecutive breathable ticks with recovered air (>=270) clears VITAL_RECOVERY
  for (let i = 0; i < 5; i++) {
    orch.updateHazardRecovery({ epoch: 1, dimension: 'overworld', stopGeneration: 0, breathable: true, airTicks: 280, inWater: true, stable: true });
  }
  assert.equal(orch.bodyNeedsAdmissionWait(), false, 'hysteresis-verified recovery must release VITAL_RECOVERY');
});

test('W2-2b: runReservedJobExecution never reverse-preempts active Tier 30 combat via yieldCombat', async () => {
  const { body } = makeFakeBodyForArbiter();
  const arbiter = new ActionArbiter(body);
  const stopLatch = new StopLatch();
  const combatLease = arbiter.acquire('reflex', 1, AUTONOMY_TIERS.COMBAT_DEFENSE, { action: 'mc.attack' });
  const orch = new ReflexOrchestrator({
    arbiter,
    stopLatch,
    events: { append: () => {} },
    metrics: { recordReflex: () => {}, recordBackoffSuppression: () => {} },
    trace: { record: () => {} },
    ownerChat: { handlePostCombat: () => {}, flushDeferredMoment: () => {}, observeCurrentBiome: () => {} },
    getBody: () => body,
    getEpoch: () => 1,
    getState: () => 'ready',
    getActiveJob: () => null,
    isForegroundReserved: () => false,
    setHandoverSince: () => {},
    wakeAdmissionWaiters: () => {},
    cancelJob: async () => {},
    onReflexDispatch: () => {},
    autonomyStacks: () => [],
    getCombatTrack: () => null,
    setCombatTrack: () => {},
    finalizeCombatTrack: () => {},
  });
  orch._activeReflex = { lease: combatLease, settled: new Promise(() => {}), silent: false, urgent: true };
  let yieldedCombat = false;
  orch.yieldReflexForJob = () => { yieldedCombat = true; };

  // Even if caller passes yieldCombat: true, Tier 30 combat MUST NOT be reverse-preempted by Tier 50 job
  assert.equal(orch.bodyNeedsAdmissionWait({ yieldCombat: true }), true);
  assert.equal(yieldedCombat, false, 'Tier 50 foreground job must NEVER reverse-preempt active Tier 30 combat');
  assert.equal(combatLease.signal.aborted, false);
});
