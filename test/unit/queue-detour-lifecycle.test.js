import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { BlockWritePolicy, OwnerRegistry } from '#dist/policy/index.js';
import { shouldOrchestrateJourney } from '#dist/body/navigation/journey-orchestrator.js';
import { DaemonCore, EventLog } from '#dist/daemon/index.js';
import { checkPolicyForCropPositions } from '#dist/daemon/enroute-opportunity-scan.js';
import { evaluateInterleaveCandidate } from '#dist/daemon/interleave-eligibility.js';
import { clampCollectOnlyInvocation } from '#dist/daemon/plan-lifecycle.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const WORLD_KEY = 'world-track-b-fixes';
const ORIGIN = { x: 0, y: 64, z: 0 };
const HOME = { x: 100, y: 64, z: 0 };
const FARM_AREA = { min: { x: 44, y: 63, z: 4 }, max: { x: 45, y: 63, z: 5 } };

function withTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedMatureFarm(body, area) {
  for (let x = area.min.x; x <= area.max.x; x++) {
    for (let z = area.min.z; z <= area.max.z; z++) {
      body.setBlock({ x, y: 63, z }, 'farmland');
      body.setBlock({ x, y: 64, z }, 'wheat', { age: 7 });
    }
  }
}

test('Track B P0-1, P1-2, P2-1: queue-execution forwards lease.onLegBoundary into body.execute(mc.move), no double-counting or spurious interleave_completed', async (t) => {
  const memDir = withTempDir(t, 'gemini-ovo-b-p0-');
  // P2-1: JourneyOrchestrator activates for 40-block walks when onLegBoundary is provided (vs 68-block default)
  assert.equal(shouldOrchestrateJourney({ to: { x: 40, y: 64, z: 0 } }, ORIGIN), false);
  assert.equal(shouldOrchestrateJourney({ to: { x: 40, y: 64, z: 0 } }, ORIGIN, { hasLegBoundary: true }), true);

  let now = 200_000;
  const events = new EventLog({ clock: () => now });
  const blockPolicy = new BlockWritePolicy();
  const body = new FakeBodyAdapter({
    position: ORIGIN,
    inventory: { iron_pickaxe: 1, wheat_seeds: 8 },
    blockPolicy,
  });
  body.getWorldFingerprint = () => '0123456789abcdef';
  seedMatureFarm(body, FARM_AREA);

  let sawOnLegBoundaryInExecCtx = false;
  let yieldedOnce = false;
  const origExec = body.execute.bind(body);
  body.execute = async (cap, args, ctx) => {
    if (cap === 'mc.move') {
      if (typeof ctx?.onLegBoundary === 'function') {
        sawOnLegBoundaryInExecCtx = true;
        if (!yieldedOnce) {
          body.pos = { x: 44, y: 64, z: 0 };
          now += 3_000;
          const action = ctx.onLegBoundary({
            legIndex: 0, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
            edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 25_000,
          });
          if (action === 'yield_for_detour') {
            yieldedOnce = true;
            return { reached: false, reason: 'enroute_detour_yield', pos: { ...body.pos }, effects: 'confirmed' };
          }
        }
      }
      body.pos = { ...HOME };
      now += 4_000;
      return { reached: true, pos: { ...HOME }, effects: 'confirmed' };
    }
    return origExec(cap, args, ctx);
  };

  let tendRuns = 0;
  const travelGate = Promise.withResolvers();
  let firstTravel = true;
  const runner = {
    start(opts) {
      return {
        done: (async () => {
          if (opts.playbook === 'travel') {
            if (firstTravel) {
              firstTravel = false;
              await travelGate.promise;
            }
            const r = await opts.dispatch('mc.move', { to: HOME });
            if (r?.reason === 'enroute_detour_yield') {
              return { state: 'ok', effects: 'confirmed', returned: { status: 'checkpoint', reason: 'enroute_detour_yield', pos: r.pos } };
            }
            return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', pos: HOME } };
          }
          if (opts.playbook === 'tend') {
            tendRuns++;
            now += 5_000;
            return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', confirmed: 4, remaining: 0 } };
          }
          return { state: 'ok', effects: 'confirmed', returned: { status: 'ok' } };
        })(),
        stop: () => {},
        softYield: () => {},
      };
    },
  };

  const core = new DaemonCore({
    body,
    runner,
    eventLog: events,
    clock: () => now,
    owners: new OwnerRegistry({ owners: ['Alice'], authMode: 'offline' }),
    profileMeta: new Map([['local', { worldKey: WORLD_KEY }]]),
    memoryDir: memDir,
    syncWaitMs: 0,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // Submit standalone travel + queued tend so queued mid-journey detour runs through real queue-execution.ts!
  const travelJob = await core.call('run_script', { playbook: 'travel', params: { intent: 'exact', to: HOME }, request_id: 'tr-1', sync_wait_ms: 0 });
  const tendJob = await core.call('run_script', { playbook: 'tend', params: { action: 'harvest', crop: 'wheat', area: FARM_AREA }, request_id: 'td-1', sync_wait_ms: 0 });
  assert.equal(tendJob.state, 'queued');
  travelGate.resolve();

  // Wait for travel + detour completion
  await core.jobs.get(travelJob.job_id).done;
  await core.jobs.get(tendJob.job_id).done;
  for (let i = 0; i < 40 && core.execState.active; i++) await new Promise((r) => setTimeout(r, 15));

  // P0-1: onLegBoundary was forwarded via queue-execution.ts execCtx into body.execute('mc.move', ..., ctx)
  assert.equal(sawOnLegBoundaryInExecCtx, true, 'lease.onLegBoundary must be forwarded into body.execute(mc.move) execCtx');
  assert.equal(yieldedOnce, true, 'mc.move must yield on leg boundary via forwarded callback');
  assert.equal(tendRuns, 1, 'queued tend detour must run once');

  // P1-2: single detour count, single 5000ms charge, single enroute_detour_completed, ZERO interleave_completed
  const completedDetours = events.rows.filter((r) => r.event.type === 'enroute_detour_completed');
  const spuriousInterleaves = events.rows.filter((r) => r.event.type === 'interleave_completed' || r.event.type === 'interleave_partial');
  assert.equal(completedDetours.length, 1, 'queued mid-journey detour must emit enroute_detour_completed exactly once');
  assert.equal(spuriousInterleaves.length, 0, 'en-route detour must never emit spurious interleave_completed');
  const journey = core.enrouteDetour.getJourney(completedDetours[0].event.journey_id);
  assert.equal(journey?.detoursTaken, 1, 'detoursTaken must be 1 (not double-counted)');
  assert.equal(journey?.detourUsedMs, 5_000, 'detourUsedMs must be charged once (5000ms)');
  assert.ok(travelJob.job_id);
});

test('Track B P1-3 & P1-4: appendPlan keeps conditional loops & active smelt watches alive; revisePlan prunes reused interleave step IDs', async (t) => {
  const memDir = withTempDir(t, 'gemini-ovo-b-plan-');
  let now = 300_000;
  const events = new EventLog({ clock: () => now });
  const blockPolicy = new BlockWritePolicy();
  const body = new FakeBodyAdapter({
    position: { x: 0, y: 64, z: 0 },
    inventory: { raw_iron: 8, coal: 4 },
    blockPolicy,
  });
  body.getWorldFingerprint = () => '0123456789abcdef';
  body.setBlock({ x: 2, y: 64, z: 0 }, 'furnace');
  body.setBlock({ x: 3, y: 64, z: 0 }, 'chest');
  body.setBlock({ x: 4, y: 64, z: 0 }, 'chest');

  const ranSteps = [];
  let releaseDeposit = null;
  let depositCount = 0;
  let smeltStarted = false;
  const runner = {
    start(opts) {
      return {
        done: (async () => {
          ranSteps.push({ playbook: opts.playbook, params: structuredClone(opts.params ?? {}) });
          if (opts.playbook === 'transfer' && opts.params?.chestPos?.x === 3 && opts.params?.mode === 'sort' && !smeltStarted) {
            depositCount++;
            if (depositCount === 1) {
              await new Promise((res) => { releaseDeposit = res; });
            }
            body.inventory.oak_log = (body.inventory.oak_log ?? 0) + 1;
            return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', confirmed: 1, remaining: 0 } };
          }
          if (opts.playbook === 'survey' && opts.params?.kind === 'site') {
            return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', kind: 'site', site: { anchor: { x: 0, y: 64, z: 0 } }, confirmed: 1, remaining: 0 } };
          }
          if (opts.playbook === 'produce' && opts.params?.wait === false) {
            return {
              state: 'ok', effects: 'confirmed',
              returned: {
                status: 'ok', reason: 'smelt_loaded', loaded: true, stillSmelting: true,
                item: 'iron_ingot', inputItem: 'raw_iron', count: 8, remaining: 8,
                expectedReadyMs: 80_000, stationPos: { x: 2, y: 64, z: 0 }, dimension: 'overworld',
              },
            };
          }
          if (opts.playbook === 'transfer') {
            return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', confirmed: 1, remaining: 0 } };
          }
          return { state: 'ok', effects: 'confirmed', returned: { status: 'ok' } };
        })(),
        stop: () => {},
        softYield: () => {},
      };
    },
  };

  const core = new DaemonCore({
    body, runner, eventLog: events, clock: () => now,
    owners: new OwnerRegistry({ owners: ['Alice'], authMode: 'offline' }),
    profileMeta: new Map([['local', { worldKey: WORLD_KEY }]]),
    memoryDir: memDir,
    syncWaitMs: 0,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // P1-3a: appendPlan while a step with `next` is in flight MUST NOT skip `next` jump!
  const loopRes = await core.call('run_script', {
    pipeline: {
      op: 'start',
      limits: { max_trips: 3 },
      steps: [
        { id: 'decide', branch: { when: { kind: 'item_count', item: 'oak_log', op: '<', value: 2 }, on_true: 'work', on_false: 'done_step' } },
        { id: 'work', playbook: 'transfer', params: { mode: 'sort', chestPos: { x: 3, y: 64, z: 0 } }, next: 'decide' },
        { id: 'done_step', playbook: 'survey', params: { kind: 'site' } },
      ],
    },
    request_id: 'p13-loop',
  });
  for (let i = 0; i < 30 && !releaseDeposit; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(releaseDeposit, 'work step should be in flight');

  // Append a trailing step while `work` (which has `next: 'decide'`) is in flight!
  const appRes = await core.call('run_script', {
    pipeline: {
      op: 'append', plan_id: loopRes.plan_id, expected_rev: 1,
      steps: [{ id: 'extra_after', playbook: 'survey', params: { kind: 'site' } }],
    },
    request_id: 'p13-append',
  });
  assert.equal(appRes.plan_rev, 2);
  releaseDeposit();
  for (let i = 0; i < 40 && core.execState.active; i++) await new Promise((r) => setTimeout(r, 15));
  assert.equal(depositCount, 2, 'appendPlan must NOT break in-flight next:"decide" loop transition');

  // P1-3b: appendPlan keeps active SmeltWatchManager watch current & blocking downstream steps!
  smeltStarted = true;
  const smeltRes = await core.call('run_script', {
    pipeline: {
      op: 'start',
      steps: [
        { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 8, wait: false, furnacePos: { x: 2, y: 64, z: 0 } } },
        { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 8, collectOnly: true, furnacePos: { x: 2, y: 64, z: 0 } } },
        { id: 'craft_b', playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 } },
        { id: 'org', playbook: 'transfer', params: { mode: 'sort', chestPos: { x: 3, y: 64, z: 0 } } },
      ],
    },
    request_id: 'p13-smelt',
  });
  for (let i = 0; i < 40 && core.execState.active; i++) await new Promise((r) => setTimeout(r, 15));

  // Appending an independent step bumps plan.rev from 1 -> 2
  const appSmelt = await core.call('run_script', {
    pipeline: {
      op: 'append', plan_id: smeltRes.plan_id, expected_rev: 1,
      steps: [{ id: 'after_smelt', playbook: 'survey', params: { kind: 'site' } }],
    },
    request_id: 'p13-smelt-app',
  });
  assert.equal(appSmelt.plan_rev, 2);
  const watches = core.smeltWatch.listWatches(WORLD_KEY);
  assert.equal(watches[0]?.planRev, 2, 'appendPlan must advance active watch planRev so reminder is not cancelled as stale_plan_rev');
  const blocked = core.smeltWatch.findBlockingWatchForStep(
    { playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 } },
    body.slotSnapshot(),
    WORLD_KEY,
  );
  assert.ok(blocked, 'appendPlan must NOT unblock downstream iron-dependent craft step');

  // P1-4: `org` was interleaved & settled earlier; revising tail to reuse step id `org` with a NEW chest must prune settledSteps['org']!
  const plan = core.execState.plans.get(smeltRes.plan_id);
  assert.ok(plan?.interleaveState?.settledSteps?.org, 'org should have settled via interleave');
  await core.call('run_script', {
    pipeline: {
      op: 'revise', plan_id: smeltRes.plan_id, expected_rev: 2,
      tail: [{ id: 'org', playbook: 'transfer', params: { mode: 'sort', chestPos: { x: 4, y: 64, z: 0 } } }],
    },
    request_id: 'p14-revise',
  });
  assert.equal(plan.interleaveState.settledSteps.org, undefined, 'revisePlan must prune settledSteps for reused step IDs');
});

test('Track B P1-5, P2-3, P2-6: dropoff double-chest private check, 3D tend Y-layer & fail-closed crop policy, and partial collectOnly clamping', async (t) => {
  // P2-3a: checkPolicyForCropPositions fails closed when blockPolicy is absent
  const missingPol = checkPolicyForCropPositions({ blockPolicy: null }, {
    worldKey: WORLD_KEY, dimension: 'overworld', positions: [{ x: 1, y: 64, z: 1 }],
  });
  assert.equal(missingPol.allowed, false);
  assert.equal(missingPol.reason, 'unverifiable_permission');

  // P2-3b: 3D terraced tend area checks upper Y layer against protection zone
  const policy3d = new BlockWritePolicy();
  policy3d.setWorldScope({ worldKey: WORLD_KEY, verified: true });
  policy3d.setWorldProtectionZones([{
    id: 'upper-terrace', worldKey: WORLD_KEY, dimension: 'overworld', label: 'terrace',
    min: { x: 10, y: 65, z: 10 }, max: { x: 12, y: 66, z: 12 },
  }]);
  const body3d = new FakeBodyAdapter({ position: { x: 10, y: 64, z: 10 }, blockPolicy: policy3d });
  const elig3d = evaluateInterleaveCandidate(
    { id: 'tend-3d', mode: 'playbook', invocation: { playbook: 'tend', params: { action: 'harvest', area: { min: { x: 10, y: 64, z: 10 }, max: { x: 11, y: 65, z: 11 } } } } },
    { body: body3d, currentEpoch: 1, worldKey: WORLD_KEY, worldProfile: 'local', dimension: 'overworld', remainingWaitMs: 60_000, now: 1000 },
  );
  assert.equal(elig3d.eligible, false, '3D tend area with protected upper Y layer must be denied');

  // P1-5: checkDropoffBeforeStep resolves double-chest partnerPos and blocks before dispatch
  const memDir = withTempDir(t, 'gemini-ovo-b-p15-');
  const dropPolicy = new BlockWritePolicy();
  const dropBody = new FakeBodyAdapter({ position: { x: 0, y: 64, z: 0 }, blockPolicy: dropPolicy });
  dropBody.getWorldFingerprint = () => '0123456789abcdef';
  dropBody.setBlock({ x: 10, y: 64, z: 5 }, { name: 'chest', properties: { facing: 'north', type: 'left' } });
  dropBody.setBlock({ x: 11, y: 64, z: 5 }, { name: 'chest', properties: { facing: 'north', type: 'right' } });
  let dispatched = 0;
  const core = new DaemonCore({
    body: dropBody,
    runner: { start: () => { dispatched++; return { done: Promise.resolve({ state: 'ok', effects: 'confirmed' }), stop: () => {} }; } },
    owners: new OwnerRegistry({ owners: ['Alice'], authMode: 'offline' }),
    profileMeta: new Map([['local', { worldKey: WORLD_KEY }]]),
    memoryDir: memDir,
  });
  t.after(() => core.close());
  await core.worldProtectionStore.loadWorld(WORLD_KEY);
  core.worldProtectionStore.upsertPrivateChestSync(WORLD_KEY, {
    id: 'priv-drop', worldKey: WORLD_KEY, dimension: 'overworld', label: 'priv', pos: { x: 10, y: 64, z: 5 },
  });
  await core.call('connect', { profile: 'local' });
  const dropPlan = await core.call('run_script', {
    pipeline: {
      op: 'start',
      objective: { item: 'cobblestone', target: 64, basis: 'collected', dropoff_pos: { x: 11, y: 64, z: 5 } },
      steps: [{ id: 'dep', playbook: 'transfer', params: { mode: 'stash', chestPos: { x: 11, y: 64, z: 5 } } }],
    },
    request_id: 'p15-drop',
  });
  assert.equal(dispatched, 0, 'private double-chest dropoff must block BEFORE dispatch');
  assert.equal(dropPlan.blocker?.reason ?? dropPlan.error?.details?.reason, 'dropoff_unauthorized');

  // P2-6: clampCollectOnlyInvocation clamps retry count to watch.remaining
  const fakeSmeltWatch = { findActiveWatchForCollect: () => ({ remaining: 3 }) };
  const clamped = clampCollectOnlyInvocation(
    { mode: 'playbook', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 8, collectOnly: true } },
    fakeSmeltWatch,
    WORLD_KEY,
  );
  assert.equal(clamped.params.count, 3);
});
