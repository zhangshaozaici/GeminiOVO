import test from 'node:test';
import assert from 'node:assert/strict';

import { EFFECT_CERTAINTY as FX, ERROR_CODES as E, ContractError, AUTONOMY_TIERS as T } from '../../dist/contracts/index.js';
import { ActionArbiter } from '../../dist/daemon/action-arbiter.js';
import { JourneyOrchestrator } from '../../dist/body/navigation/journey-orchestrator.js';
import { ScriptRunner } from '../../dist/runner/script-runner.js';
import { executeProjectileShot } from '../../dist/body/v5/use/projectile-use.js';
import { executeHeldUse } from '../../dist/body/v5/use/held-use.js';

const pt = (x, y = 64, z = 0) => ({ x, y, z });

test('Track C1: JourneyOrchestrator paused_by_reflex does not increment stagnantLegs or abort after 2 pauses', async () => {
  let legCalls = 0;
  let now = 1000;
  const orch = new JourneyOrchestrator({
    getPos: () => pt(0.5, 64, 0.5),
    now: () => now,
    runLeg: async () => {
      legCalls++;
      now += 300;
      if (legCalls <= 2) {
        return { reached: false, reason: 'paused_by_reflex', pos: pt(0.5, 64, 0.5), edits: { broken: 0, placed: 0, opened: 0 } };
      }
      if (legCalls === 3) {
        return { reached: false, reason: 'search_budget', pos: pt(8, 64, 0.5), edits: { broken: 0, placed: 0, opened: 0 } };
      }
      return { reached: true, reason: null, pos: pt(20, 64, 0), edits: { broken: 0, placed: 0, opened: 0 } };
    },
  });
  const res = await orch.execute({ to: pt(20, 64, 0), range: 1.5, route: 'wilderness' });
  assert.equal(res.reached, true, '2 paused_by_reflex legs followed by 1 search_budget must not trip stagnantLegs>=2 and abort journey');
  assert.equal(legCalls, 4);
});

test('Track C2: Main-hand bow draw interrupted by real ActionArbiter.suspend cancels cleanly once without duplicate slot swaps', async () => {
  const writes = [];
  const bot = {
    quickBarSlot: 0,
    usingHeldItem: false,
    entity: { position: pt(0.5, 64, 0.5), eyeHeight: 1.62, yaw: 0, pitch: 0, onGround: true },
    entities: {},
    inventory: {
      slots: Array.from({ length: 46 }, (_, i) => (i === 36 ? { name: 'bow', count: 1, slot: 36 } : i === 37 ? { name: 'arrow', count: 16, slot: 37 } : null)),
      items: () => [{ name: 'bow', count: 1, slot: 36 }, { name: 'arrow', count: 16, slot: 37 }],
    },
    _client: { write: (type, data) => { writes.push({ type, data }); return true; } },
    setQuickBarSlot: (s) => { bot.quickBarSlot = s; writes.push({ type: 'held_item_slot', data: { slotId: s } }); },
    activateItem: () => { bot.usingHeldItem = true; writes.push({ type: 'use_item', data: { hand: 0 } }); },
    deactivateItem: () => { bot.usingHeldItem = false; writes.push({ type: 'block_dig', data: { status: 5 } }); },
    look: async () => {},
  };
  const driver = {
    epoch: 1,
    _activeHold: null,
    terrain: () => ({ at: () => ({ loaded: true, name: 'air', isAir: true, shapes: [] }), clearRay: () => true }),
    ledger: {
      item: (s) => (s === 36 ? { name: 'bow', count: 1, slot: 36 } : s === 37 ? { name: 'arrow', count: 16, slot: 37 } : null),
      items: () => [{ name: 'bow', count: 1, slot: 36 }, { name: 'arrow', count: 16, slot: 37 }],
      slots: new Map([[36, { name: 'bow', count: 1, slot: 36 }], [37, { name: 'arrow', count: 16, slot: 37 }]]),
    },
    releaseControlKeys: () => {
      if (driver._activeHold?.isBow) {
        driver._activeHold = null;
        bot.setQuickBarSlot((bot.quickBarSlot + 1) % 9);
      }
      return true;
    },
  };
  const arbiter = new ActionArbiter(driver);
  const lease = arbiter.acquire('bow-job', 1, T.COGNITIVE_TASK, { action: 'mc.use' });
  const shotPromise = arbiter.execute(lease, true, (ctx) => {
    const op = {
      bot,
      epoch: 1,
      signal: ctx.signal,
      guard: () => {
        if (ctx.signal.aborted) throw ctx.signal.reason;
      },
      _dispatched: false,
      _mutated: false,
    };
    return executeProjectileShot(driver, op, {
      heldItem: { name: 'bow', count: 1, slot: 36 },
      heldName: 'bow',
      activeSlot: 36,
      handWire: 0,
      aim: {},
      holdMs: 1000,
      timeoutMs: 2500,
      terrain: driver.terrain(),
      authUse: () => null,
    });
  });
  setTimeout(async () => {
    await arbiter.suspend(lease, 'reflex_suspend');
    arbiter.resume(lease);
  }, 25);

  const res = await shotPromise;
  assert.equal(res.effects, FX.CONFIRMED, 'real ActionArbiter.suspend on bow draw must return effects=confirmed');
  assert.equal(res.reason, 'paused_by_reflex');
  const slotSwaps = writes.filter((w) => w.type === 'held_item_slot');
  assert.equal(slotSwaps.length, 1, 'must not emit duplicate held_item_slot packets after fastCleanup already cancelled bow');
});

test('Track C3: Eat cancel respects vanilla 800ms/1600ms windows (not inflated holdMs) and urgent reflex pause skips blocking settle sleep', async (t) => {
  const realDateNow = Date.now;
  let fakeNow = 10_000;
  Date.now = () => fakeNow;
  t.after(() => { Date.now = realDateNow; });

  const bot = {
    food: 12,
    quickBarSlot: 0,
    usingHeldItem: false,
    player: { ping: 20 },
    entity: { position: pt(0.5, 64, 0.5), yaw: 0, pitch: 0 },
    deactivateItem: () => { bot.usingHeldItem = false; },
    activateItem: () => { bot.usingHeldItem = true; },
  };
  const makeDriver = (itemName, advanceMs, abortReason = null) => {
    const ac = new AbortController();
    let settledClean = false;
    const driver = {
      epoch: 1,
      _activeHold: null,
      session: { bot, shieldRaised: false, ended: false },
      data: { foodsByName: { dried_kelp: { name: 'dried_kelp', foodPoints: 1 }, cooked_beef: { name: 'cooked_beef', foodPoints: 8 } } },
      ledger: { item: (s) => (s === 36 ? { name: itemName, count: 4, slot: 36 } : null) },
      actionTxn: {
        run: async () => {
          fakeNow += advanceMs;
          if (abortReason) ac.abort(abortReason);
          return {
            effects: FX.UNKNOWN,
            reason: 'aborted',
            observed: { changedSlots: [] },
            _settleAbortedClean: () => { settledClean = true; },
          };
        },
      },
    };
    return { driver, ac, wasSettledClean: () => settledClean };
  };

  // 1. Late dried_kelp abort at 620ms (> 800-250) with non-urgent abort runs short settle (<150ms) and settles clean.
  const c1 = makeDriver('dried_kelp', 620);
  const t1 = performance.now();
  const res1 = await executeHeldUse(c1.driver, { bot, epoch: 1, signal: c1.ac.signal, guard: () => {} }, {
    via: 'held', gesture: 'hold', held: 'dried_kelp', holdMs: 2100, timeoutMs: 2500,
    hand: 'main', activeSlot: 36, heldItem: { name: 'dried_kelp', count: 4, slot: 36 },
    heldName: 'dried_kelp', handWire: 0, dimension: 'overworld',
    aim: {}, authUse: () => null,
    terrain: { at: () => ({ loaded: true, name: 'air', isAir: true, shapes: [] }), clearRay: () => true },
  });
  const wall1 = performance.now() - t1;
  assert.equal(res1.effects, FX.CONFIRMED);
  assert.equal(c1.wasSettledClean(), true);
  assert.ok(wall1 >= 50 && wall1 < 200, `non-urgent late eat settle should wait bounded 60-120ms, got ${wall1}ms`);

  // 2. Late cooked_beef abort at 1650ms (even when holdMs=2100!) under urgent paused_by_reflex skips sleep immediately (<40ms) and reports unknown.
  const c2 = makeDriver('cooked_beef', 1650, new ContractError(E.INTERRUPTED, 'Paused by reflex.', { details: { reason: 'paused_by_reflex' } }));
  const t2 = performance.now();
  const res2 = await executeHeldUse(c2.driver, { bot, epoch: 1, signal: c2.ac.signal, guard: () => {} }, {
    via: 'held', gesture: 'hold', held: 'cooked_beef', holdMs: 2100, timeoutMs: 2500,
    hand: 'main', activeSlot: 36, heldItem: { name: 'cooked_beef', count: 4, slot: 36 },
    heldName: 'cooked_beef', handWire: 0, dimension: 'overworld',
    aim: {}, authUse: () => null,
    terrain: { at: () => ({ loaded: true, name: 'air', isAir: true, shapes: [] }), clearRay: () => true },
  });
  const wall2 = performance.now() - t2;
  assert.equal(res2.effects, FX.UNKNOWN, 'past 1600ms vanilla eat window under urgent preempt must NOT claim aborted_clean');
  assert.ok(wall2 < 40, `urgent reflex preempt must not sleep in eat settle, got ${wall2}ms`);
});

test('Track C4: ScriptRunner default quiesceTimeoutMs raised to 300ms (max 600ms) to avoid killing healthy workers under tick lag', async (t) => {
  const defaultRunner = new ScriptRunner({ overrideDir: null });
  const clampedRunner = new ScriptRunner({ quiesceTimeoutMs: 999, overrideDir: null });
  t.after(() => Promise.all([defaultRunner.close(), clampedRunner.close()]));
  assert.equal(defaultRunner.quiesceTimeoutMs, 300);
  assert.equal(clampedRunner.quiesceTimeoutMs, 600);
});
