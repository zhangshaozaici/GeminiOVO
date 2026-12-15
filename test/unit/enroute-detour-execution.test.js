import assert from 'node:assert/strict';
import test from 'node:test';

import { DaemonCore, EventLog, isAttentionEvent } from '#dist/daemon/index.js';
import { OwnerRegistry } from '#dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const WORLD_KEY = 'world-local';
const ORIGIN = { x: 0, y: 64, z: 0 };
const HOME = { x: 100, y: 64, z: 0 };
const FARM1_AREA = { min: { x: 44, y: 63, z: 4 }, max: { x: 45, y: 63, z: 5 } };
const FARM2_AREA = { min: { x: 72, y: 63, z: 4 }, max: { x: 73, y: 63, z: 5 } };
const FAR_FARM_AREA = { min: { x: 44, y: 63, z: 62 }, max: { x: 45, y: 63, z: 63 } };

function seedFarm(body, area, { block = 'wheat', age = 7 } = {}) {
  for (let x = area.min.x; x <= area.max.x; x++) {
    for (let z = area.min.z; z <= area.max.z; z++) {
      body.setBlock({ x, y: 63, z }, 'farmland');
      body.setBlock({ x, y: 64, z }, block, block === 'wheat' ? { age } : null);
    }
  }
}

function makeDaemonRig(t, { position = ORIGIN, inventory, wheat1Age = 7, wheat2Age = 7, protectedFarm1 = false, onStart } = {}) {
  let now = 200_000;
  const clock = () => now;
  const events = new EventLog({ clock });
  const body = new FakeBodyAdapter({
    position,
    inventory: inventory ?? { iron_pickaxe: 1, raw_iron: 16, wheat_seeds: 8 },
  });
  seedFarm(body, FARM1_AREA, { age: wheat1Age });
  seedFarm(body, FARM2_AREA, { age: wheat2Age });
  seedFarm(body, FAR_FARM_AREA, { age: 7 });

  const launched = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  const runner = {
    start(opts) {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      launched.push({ playbook: opts.playbook, params: structuredClone(opts.params ?? {}), at: now });
      const handle = onStart(opts, { body, core, advanceTime: (ms) => { now += ms; }, getNow: () => now });
      const done = Promise.resolve(handle.done ?? handle).finally(() => { inFlight -= 1; });
      return { done, stop: () => handle.stop?.(), softYield: (y) => handle.softYield?.(y) };
    },
  };

  const core = new DaemonCore({
    body, runner, eventLog: events, clock,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    profileMeta: new Map([['local', { worldKey: WORLD_KEY }]]),
    memoryDir: null, tracePath: null, metricsPath: null, ambientChat: false,
  });
  t.after(() => core.close());

  if (protectedFarm1) {
    core.worldProtectionStore.upsertZoneSync(WORLD_KEY, {
      id: 'farm1-protected', worldKey: WORLD_KEY, dimension: 'overworld', label: 'protected_farm',
      min: { x: 40, y: 60, z: 0 }, max: { x: 50, y: 70, z: 10 },
    });
  }

  return {
    core, body, events, launched,
    getMaxConcurrent: () => maxConcurrent,
    advanceTime: (ms) => { now += ms; },
    getNow: () => now,
  };
}

function makeTravelHandler({ onLegMove } = {}) {
  return (opts, ctx) => {
    const { body, core, advanceTime } = ctx;
    const to = opts.params?.to ?? HOME;
    const lease = core.arbiter.lease;
    if (onLegMove) return onLegMove(opts, { ...ctx, lease, to });
    // Simulate a 2-leg journey: leg 0 -> x=44 (near farm1), leg 1 -> x=72 (near farm2), leg 2 -> HOME.
    const waypoints = [{ x: 44, y: 64, z: 0 }, { x: 72, y: 64, z: 0 }, to];
    for (let i = 0; i < waypoints.length; i++) {
      const wp = waypoints[i];
      if (body.pos.x >= wp.x - 1 && i < waypoints.length - 1) continue;
      body.pos = { ...wp };
      advanceTime(3_000);
      const isFinal = i === waypoints.length - 1;
      if (!isFinal && typeof lease?.onLegBoundary === 'function') {
        const decision = lease.onLegBoundary({
          legIndex: i, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: to,
          edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 20_000,
        });
        if (decision === 'yield_for_detour') {
          return {
            state: 'ok', effects: 'confirmed',
            returned: { status: 'checkpoint', playbook: 'travel', reached: false, reason: 'enroute_detour_yield', pos: { ...body.pos }, effects: 'confirmed' },
          };
        }
      }
    }
    return {
      state: 'ok', effects: 'confirmed',
      returned: { status: 'ok', playbook: 'travel', reached: true, pos: { ...to }, confirmed: 1, remaining: 0, effects: 'confirmed' },
    };
  };
}

test('Contrast: direct travel has zero wakeups/detours; eligible en-route harvest settles once, resumes home, rejects 2nd detour', async (t) => {
  // A. Direct travel with only a too-far (>30s) trailing harvest: zero detours during travel, zero mid-trip wakeups.
  const directRig = makeDaemonRig(t, {
    onStart(opts, ctx) {
      if (opts.playbook === 'travel') return makeTravelHandler()(opts, ctx);
      if (opts.playbook === 'tend') {
        ctx.advanceTime(4_000);
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'tend', harvested: 4, confirmed: 4, remaining: 0, effects: 'confirmed' } };
      }
      throw new Error(`Unexpected: ${JSON.stringify(opts)}`);
    },
  });
  await directRig.core.call('connect', { profile: 'local' });
  const directSeq0 = directRig.events.seq;
  const directRes = await directRig.core.call('run_script', {
    request_id: 'direct-travel-1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'go_home', playbook: 'travel', params: { to: HOME } },
        { id: 'far_wheat', playbook: 'tend', params: { action: 'harvest', crop: 'wheat', area: FAR_FARM_AREA } },
      ],
    },
  });
  assert.equal(directRes.plan_state, 'completed', JSON.stringify(directRes));
  assert.deepEqual(directRig.launched.map((l) => l.playbook), ['travel', 'tend']);
  assert.equal(directRig.events.rows.filter((r) => r.event.type === 'enroute_detour_started').length, 0);
  const directAttention = directRig.events.rows.filter(
    (r) => r.event.seq > directSeq0 && isAttentionEvent(r.event) && !['plan_finished', 'queue_low_water'].includes(r.event.type),
  );
  assert.equal(directAttention.length, 0, `direct travel must not wake AI mid-trip: ${JSON.stringify(directAttention.map((r) => r.event.type))}`);

  // B. Eligible en-route harvest: travel leg0 -> detour harvest1 -> resume travel past farm2 (no 2nd detour!) -> home -> skip harvest1 -> run harvest2.
  const detourRig = makeDaemonRig(t, {
    onStart(opts, ctx) {
      if (opts.playbook === 'travel') return makeTravelHandler()(opts, ctx);
      if (opts.playbook === 'tend') {
        const minX = opts.params?.area?.min?.x;
        ctx.advanceTime(5_000);
        ctx.body.inventory.wheat = (ctx.body.inventory.wheat ?? 0) + 4;
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'tend', harvested: 4, confirmed: 4, remaining: 0, area: opts.params?.area, tag: minX, effects: 'confirmed' } };
      }
      throw new Error(`Unexpected: ${JSON.stringify(opts)}`);
    },
  });
  await detourRig.core.call('connect', { profile: 'local' });
  const detourSeq0 = detourRig.events.seq;
  const detourRes = await detourRig.core.call('run_script', {
    request_id: 'detour-travel-1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'go_home', playbook: 'travel', params: { to: HOME } },
        { id: 'harvest_1', playbook: 'tend', params: { action: 'harvest', crop: 'wheat', area: FARM1_AREA } },
        { id: 'harvest_2', playbook: 'tend', params: { action: 'harvest', crop: 'wheat', area: FARM2_AREA } },
      ],
    },
  });
  assert.equal(detourRes.plan_state, 'completed', JSON.stringify(detourRes));
  assert.equal(detourRig.getMaxConcurrent(), 1, 'strictly single controller at all times');
  assert.deepEqual(
    detourRig.launched.map((l) => (l.playbook === 'tend' ? `tend:${l.params?.area?.min?.x}` : 'travel')),
    ['travel', 'tend:44', 'travel', 'tend:72'],
    'harvest_1 runs en route once, travel resumes home without 2nd detour, harvest_1 is not repeated, harvest_2 runs after home',
  );
  const detourEvents = detourRig.events.rows.map((r) => r.event.type);
  assert.equal(detourEvents.filter((e) => e === 'enroute_detour_started').length, 1);
  assert.equal(detourEvents.filter((e) => e === 'enroute_detour_completed').length, 1);
  const midTripAttention = detourRig.events.rows.filter(
    (r) => r.event.seq > detourSeq0 && isAttentionEvent(r.event) && !['plan_finished', 'queue_low_water'].includes(r.event.type),
  );
  assert.equal(midTripAttention.length, 0, `en-route detour completes locally without waking AI: ${JSON.stringify(midTripAttention.map((r) => r.event.type))}`);

  const planStatus = await detourRig.core.call('status', { plan_id: detourRes.plan_id });
  assert.equal(planStatus.confirmed_outputs?.harvest_1?.enroute_detour, true);
});

test('Repeated obstacle replans do NOT refresh detour quota; urgent/protected/immature conditions skip detour', async (t) => {
  // 1. Replanning during resumed travel must not allow a 2nd detour.
  let travelRuns = 0;
  const replanRig = makeDaemonRig(t, {
    position: { x: 40, y: 64, z: 0 },
    onStart(opts, ctx) {
      if (opts.playbook === 'travel') {
        travelRuns += 1;
        const lease = ctx.core.arbiter.lease;
        ctx.body.pos = { x: 70, y: 64, z: 0 };
        // Fire 3 leg-boundary checks with increasing obstacle replans right next to FARM2!
        for (let r = 1; r <= 3; r++) {
          const decision = lease?.onLegBoundary?.({
            legIndex: r, pos: { x: 70, y: 64, z: 0 }, originPos: { x: 40, y: 64, z: 0 }, destinationPos: HOME,
            edits: { broken: 0, placed: 0, opened: 0 }, replans: r, remainingMs: 25_000, reason: 'stuck',
          });
          assert.notEqual(decision, 'yield_for_detour', 'replans must never refresh 1-detour quota');
        }
        ctx.body.pos = { ...HOME };
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'travel', reached: true, pos: { ...HOME }, confirmed: 1, remaining: 0, effects: 'confirmed' } };
      }
      if (opts.playbook === 'tend') {
        ctx.advanceTime(4_000);
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'tend', harvested: 4, confirmed: 4, remaining: 0, effects: 'confirmed' } };
      }
      throw new Error(`Unexpected: ${JSON.stringify(opts)}`);
    },
  });
  await replanRig.core.call('connect', { profile: 'local' });
  const replanRes = await replanRig.core.call('run_script', {
    request_id: 'replan-quota-1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'go_home', playbook: 'travel', params: { to: HOME } },
        { id: 'harvest_1', playbook: 'tend', params: { action: 'harvest', crop: 'wheat', area: FARM1_AREA } },
        { id: 'harvest_2', playbook: 'tend', params: { action: 'harvest', crop: 'wheat', area: FARM2_AREA } },
      ],
    },
  });
  assert.equal(replanRes.plan_state, 'completed');
  assert.equal(travelRuns, 1);
  assert.deepEqual(
    replanRig.launched.map((l) => (l.playbook === 'tend' ? `tend:${l.params?.area?.min?.x}` : 'travel')),
    ['tend:44', 'travel', 'tend:72'],
  );

  // 2. Protected farmland & urgent retreat_home skip detour cleanly.
  for (const [label, opts] of [
    ['protected farmland', { protectedFarm1: true, travelParams: { to: HOME } }],
    ['urgent retreat_home', { protectedFarm1: false, travelParams: { intent: 'retreat_home', to: HOME } }],
    ['immature wheat', { wheat1Age: 3, travelParams: { to: HOME } }],
  ]) {
    const skipRig = makeDaemonRig(t, {
      position: { x: 40, y: 64, z: 0 },
      wheat1Age: opts.wheat1Age ?? 7,
      protectedFarm1: Boolean(opts.protectedFarm1),
      onStart(inv, ctx) {
        if (inv.playbook === 'travel') {
          ctx.body.pos = { ...HOME };
          return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'travel', reached: true, pos: { ...HOME }, confirmed: 1, remaining: 0, effects: 'confirmed' } };
        }
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'tend', harvested: 0, confirmed: 0, remaining: 0, reason: 'already_satisfied', effects: 'confirmed' } };
      },
    });
    await skipRig.core.call('connect', { profile: 'local' });
    const res = await skipRig.core.call('run_script', {
      request_id: `skip-${label}`,
      pipeline: {
        op: 'start',
        steps: [
          { id: 'go_home', playbook: 'travel', params: opts.travelParams },
          { id: 'harvest_1', playbook: 'tend', params: { action: 'harvest', crop: 'wheat', area: FARM1_AREA } },
        ],
      },
    });
    assert.equal(res.plan_state, 'completed', label);
    assert.equal(skipRig.launched[0].playbook, 'travel', `${label}: must NOT detour before travel`);
    assert.equal(skipRig.events.rows.filter((r) => r.event.type === 'enroute_detour_started').length, 0, label);
  }
});

test('Mid-detour risk settles safely and resumes home; FX.UNKNOWN fences immediately without replay', async (t) => {
  // 1. Clean mid-detour hazard/reflex abort -> safe settle, quota consumed, resumes travel to original HOME.
  let tendCalls = 0;
  const abortRig = makeDaemonRig(t, {
    position: { x: 40, y: 64, z: 0 },
    onStart(opts, ctx) {
      if (opts.playbook === 'tend') {
        tendCalls += 1;
        if (tendCalls === 1) {
          ctx.advanceTime(3_000);
          return { state: 'ok', effects: 'confirmed', returned: { status: 'checkpoint', playbook: 'tend', reason: 'paused_by_reflex', harvested: 1, confirmed: 1, remaining: 3, effects: 'confirmed' } };
        }
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'tend', harvested: 3, confirmed: 3, remaining: 0, effects: 'confirmed' } };
      }
      if (opts.playbook === 'travel') {
        ctx.body.pos = { ...HOME };
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'travel', reached: true, pos: { ...HOME }, confirmed: 1, remaining: 0, effects: 'confirmed' } };
      }
      throw new Error(`Unexpected: ${JSON.stringify(opts)}`);
    },
  });
  await abortRig.core.call('connect', { profile: 'local' });
  const abortRes = await abortRig.core.call('run_script', {
    request_id: 'mid-detour-abort-1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'go_home', playbook: 'travel', params: { to: HOME } },
        { id: 'harvest_1', playbook: 'tend', params: { action: 'harvest', crop: 'wheat', area: FARM1_AREA } },
      ],
    },
  });
  assert.equal(abortRes.plan_state, 'completed', JSON.stringify(abortRes));
  assert.deepEqual(abortRig.launched.map((l) => l.playbook), ['tend', 'travel', 'tend']);
  assert.ok(abortRig.events.rows.some((r) => r.event.type === 'enroute_detour_aborted' && r.event.safe_settled === true));
  assert.deepEqual(abortRig.body.pos, HOME);

  // 2. Mid-detour FX.UNKNOWN write -> fences immediately, never replays, never silently resumes travel.
  const unknownRig = makeDaemonRig(t, {
    position: { x: 40, y: 64, z: 0 },
    onStart(opts) {
      if (opts.playbook === 'tend') {
        return { state: 'error', effects: 'unknown', returned: { status: 'escalate', playbook: 'tend', reason: 'dig_confirm_timeout', effects: 'unknown' } };
      }
      throw new Error(`Must not resume travel after FX.UNKNOWN: ${JSON.stringify(opts)}`);
    },
  });
  await unknownRig.core.call('connect', { profile: 'local' });
  const unkRes = await unknownRig.core.call('run_script', {
    request_id: 'mid-detour-unknown-1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'go_home', playbook: 'travel', params: { to: HOME } },
        { id: 'harvest_1', playbook: 'tend', params: { action: 'harvest', crop: 'wheat', area: FARM1_AREA } },
      ],
    },
  });
  assert.equal(unkRes.plan_state, 'needs_attention');
  assert.equal(unkRes.effects, 'unknown');
  assert.equal(unkRes.blocker?.requires_revision, true);
  assert.deepEqual(unknownRig.launched.map((l) => l.playbook), ['tend']);
});

test('Queued jobs [travel, tend] detour once and settle queued todo; owner stop mid-detour halts without resuming travel', async (t) => {
  // 1. Standalone queued travel + queued tend: passes farm1 mid-journey -> harvests queued tend once -> reaches HOME.
  const qRig = makeDaemonRig(t, {
    position: ORIGIN,
    onStart(opts, ctx) {
      if (opts.playbook === 'travel') return makeTravelHandler()(opts, ctx);
      if (opts.playbook === 'tend') {
        ctx.advanceTime(4_000);
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'tend', harvested: 4, confirmed: 4, remaining: 0, effects: 'confirmed' } };
      }
      throw new Error(`Unexpected: ${JSON.stringify(opts)}`);
    },
  });
  await qRig.core.call('connect', { profile: 'local' });
  // Start travel async (sync_wait_ms: 0) with a held gate so we can queue tend before leg 0 finishes.
  const gate = Promise.withResolvers();
  let firstTravel = true;
  const origRunnerStart = qRig.core.runner.start.bind(qRig.core.runner);
  qRig.core.runner.start = (opts) => {
    if (opts.playbook === 'travel' && firstTravel) {
      firstTravel = false;
      const done = gate.promise.then(() => origRunnerStart(opts).done);
      return { done, stop() {} };
    }
    return origRunnerStart(opts);
  };
  const travelCall = qRig.core.call('run_script', {
    request_id: 'q-travel-1', playbook: 'travel', params: { to: HOME }, sync_wait_ms: 0,
  });
  const travelAck = await travelCall;
  assert.equal(travelAck.state, 'running');
  const tendAck = await qRig.core.call('run_script', {
    request_id: 'q-tend-1', playbook: 'tend', params: { action: 'harvest', crop: 'wheat', area: FARM1_AREA }, sync_wait_ms: 0,
  });
  assert.equal(tendAck.state, 'queued');
  gate.resolve();
  const travelDone = await qRig.core.jobs.get(travelAck.job_id).done;
  const tendDone = await qRig.core.jobs.get(tendAck.job_id).done;
  assert.equal(travelDone.state, 'ok');
  assert.equal(tendDone.state, 'ok');
  assert.deepEqual(qRig.body.pos, HOME);
  assert.equal(qRig.launched.filter((l) => l.playbook === 'tend').length, 1, 'queued harvest runs strictly once');

  // 2. Owner stop mid-detour halts immediately and never resumes travel.
  const stopGate = Promise.withResolvers();
  const stopRig = makeDaemonRig(t, {
    position: { x: 40, y: 64, z: 0 },
    onStart(opts) {
      if (opts.playbook === 'tend') {
        return {
          done: stopGate.promise,
          stop() { stopGate.resolve({ state: 'stopped', effects: 'confirmed', reason: 'stopped' }); },
        };
      }
      throw new Error(`Must NOT launch travel after owner stop: ${JSON.stringify(opts)}`);
    },
  });
  await stopRig.core.call('connect', { profile: 'local' });
  const runningPlan = await stopRig.core.call('run_script', {
    request_id: 'stop-detour-1',
    sync_wait_ms: 0,
    pipeline: {
      op: 'start',
      steps: [
        { id: 'go_home', playbook: 'travel', params: { to: HOME } },
        { id: 'harvest_1', playbook: 'tend', params: { action: 'harvest', crop: 'wheat', area: FARM1_AREA } },
      ],
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  await stopRig.core.call('stop', {});
  const stoppedReceipt = await stopRig.core.jobs.get(runningPlan.job_id).done;
  assert.equal(stoppedReceipt.state, 'stopped');
  assert.equal(stopRig.core.stopLatch.halted, true);
  assert.equal(stopRig.core.enrouteDetour.getActiveJourney(), null);
  assert.deepEqual(stopRig.launched.map((l) => l.playbook), ['tend']);
});
