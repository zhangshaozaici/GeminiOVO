import assert from 'node:assert/strict';
import test from 'node:test';

import { DaemonCore, EventLog } from '#dist/daemon/index.js';
import { BlockWritePolicy, OwnerRegistry } from '#dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const WORLD_KEY = 'world-enroute-49';
const ORIGIN = { x: 0, y: 64, z: 0 };
const HOME = { x: 100, y: 64, z: 0 };
const FARM1_AREA = { min: { x: 44, y: 63, z: 4 }, max: { x: 45, y: 63, z: 5 } };

function seedFarm(body, area, { block = 'wheat', age = 7 } = {}) {
  for (let x = area.min.x; x <= area.max.x; x++) {
    for (let z = area.min.z; z <= area.max.z; z++) {
      body.setBlock({ x, y: 63, z }, 'farmland');
      body.setBlock({ x, y: 64, z }, block, block === 'wheat' ? { age } : null);
    }
  }
}

function makeRig(t, {
  position = ORIGIN,
  owners = ['Alice'],
  friends = ['FriendA'],
  worldKey = WORLD_KEY,
  seedHex = '0123456789abcdef',
  wheatAge = 7,
  memoryDir = null,
  onStart,
} = {}) {
  let now = 300_000;
  const clock = () => now;
  const events = new EventLog({ clock });
  const blockPolicy = new BlockWritePolicy();
  const body = new FakeBodyAdapter({
    position,
    inventory: { iron_pickaxe: 1, raw_iron: 16, wheat_seeds: 8 },
    blockPolicy,
  });
  body.getWorldFingerprint = () => seedHex;
  if (wheatAge !== null) seedFarm(body, FARM1_AREA, { age: wheatAge });

  const launched = [];
  const runner = {
    start(opts) {
      launched.push({ playbook: opts.playbook, params: structuredClone(opts.params ?? {}), at: now });
      const handle = onStart(opts, { body, core, advanceTime: (ms) => { now += ms; }, getNow: () => now });
      const done = Promise.resolve(handle.done ?? handle);
      return { done, stop: () => handle.stop?.(), softYield: (y) => handle.softYield?.(y) };
    },
  };

  const core = new DaemonCore({
    body,
    runner,
    eventLog: events,
    clock,
    owners: new OwnerRegistry({ owners, friends, authMode: 'offline' }),
    profileMeta: new Map([['local', worldKey ? { worldKey } : {}]]),
    memoryDir,
    tracePath: null,
    metricsPath: null,
    ambientChat: false,
  });
  t.after(() => core.close());

  return {
    core,
    body,
    events,
    launched,
    blockPolicy,
    advanceTime: (ms) => { now += ms; },
    getNow: () => now,
  };
}

test('Ask-once while walking: proposes without preempting travel, replans do not repeat, rejection keeps walking, authorized todo does not re-ask', async (t) => {
  // 1. Unassigned mature wheat along route -> asks once, obstacle replans do NOT re-ask, no reply -> walks straight to HOME.
  const silentRig = makeRig(t, {
    onStart(opts, { body, core, advanceTime }) {
      if (opts.playbook !== 'travel') throw new Error(`Unexpected playbook: ${opts.playbook}`);
      const lease = core.arbiter.lease;
      const legs = [
        { pos: { x: 36, y: 64, z: 0 }, replans: 0, reason: undefined },
        { pos: { x: 40, y: 64, z: 0 }, replans: 1, reason: 'stuck' },
        { pos: { x: 43, y: 64, z: 0 }, replans: 2, reason: 'stuck' },
        { pos: { x: 75, y: 64, z: 0 }, replans: 2, reason: undefined },
      ];
      for (let i = 0; i < legs.length; i++) {
        body.pos = { ...legs[i].pos };
        advanceTime(2_000);
        const decision = lease?.onLegBoundary?.({
          legIndex: i,
          pos: { ...body.pos },
          originPos: ORIGIN,
          destinationPos: HOME,
          edits: { broken: 0, placed: 0, opened: 0 },
          replans: legs[i].replans,
          remainingMs: 25_000,
          ...(legs[i].reason ? { reason: legs[i].reason } : {}),
        });
        assert.equal(decision, 'continue', 'asking while walking must never preempt travel');
      }
      body.pos = { ...HOME };
      return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'travel', reached: true, pos: { ...HOME }, confirmed: 1, remaining: 0, effects: 'confirmed' } };
    },
  });
  await silentRig.core.call('connect', { profile: 'local' });
  const silentRes = await silentRig.core.call('run_script', {
    request_id: 'ask-once-silent',
    pipeline: { op: 'start', steps: [{ id: 'go_home', playbook: 'travel', params: { to: HOME } }] },
  });
  assert.equal(silentRes.plan_state, 'completed');
  assert.deepEqual(silentRig.launched.map((l) => l.playbook), ['travel']);
  assert.deepEqual(silentRig.body.pos, HOME);
  const proposedEvs = silentRig.events.rows.filter((r) => r.event.type === 'enroute_opportunity_proposed');
  assert.equal(proposedEvs.length, 1, 'same wheat patch must be proposed strictly once across replans');
  assert.equal(silentRig.body.chatLines.length, 1, 'concise chat prompt sent once');
  assert.equal(silentRig.core.ownerProposals.getPending('name:alice')?.kind, 'enroute_opportunity');

  // 2. Owner explicitly rejects while walking -> travel continues without soft-yield and no harvest runs.
  let softYieldCalled = false;
  const rejectRig = makeRig(t, {
    onStart(opts, { body, core, advanceTime }) {
      if (opts.playbook !== 'travel') throw new Error(`Unexpected playbook: ${opts.playbook}`);
      const lease = core.arbiter.lease;
      body.pos = { x: 38, y: 64, z: 0 };
      advanceTime(2_000);
      assert.equal(lease?.onLegBoundary?.({
        legIndex: 0, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
        edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 25_000,
      }), 'continue');
      // Owner rejects mid-walk
      body.playerChat('Alice', '不用了');
      body.pos = { x: 44, y: 64, z: 0 };
      advanceTime(1_000);
      assert.equal(lease?.onLegBoundary?.({
        legIndex: 1, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
        edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 22_000,
      }), 'continue');
      body.pos = { ...HOME };
      return {
        done: { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'travel', reached: true, pos: { ...HOME }, confirmed: 1, remaining: 0, effects: 'confirmed' } },
        softYield() { softYieldCalled = true; },
      };
    },
  });
  await rejectRig.core.call('connect', { profile: 'local' });
  const rejRes = await rejectRig.core.call('run_script', {
    request_id: 'ask-once-reject',
    pipeline: { op: 'start', steps: [{ id: 'go_home', playbook: 'travel', params: { to: HOME } }] },
  });
  assert.equal(rejRes.plan_state, 'completed');
  assert.equal(softYieldCalled, false, 'rejection reply must not trigger owner soft-yield');
  assert.deepEqual(rejectRig.launched.map((l) => l.playbook), ['travel']);
  assert.ok(rejectRig.events.rows.some((r) => r.event.type === 'proposal_resolved' && r.event.outcome === 'rejected'));

  // 3. Already-authorized harvest todo for the same wheat field -> does NOT emit an opportunity proposal.
  const authRig = makeRig(t, {
    onStart(opts, { body, core, advanceTime }) {
      if (opts.playbook === 'travel') {
        const lease = core.arbiter.lease;
        if (body.pos.x < 40) {
          body.pos = { x: 38, y: 64, z: 0 };
          advanceTime(2_000);
          const d = lease?.onLegBoundary?.({
            legIndex: 0, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
            edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 25_000,
          });
          if (d === 'yield_for_detour') {
            return { state: 'ok', effects: 'confirmed', returned: { status: 'checkpoint', playbook: 'travel', reached: false, reason: 'enroute_detour_yield', pos: { ...body.pos }, effects: 'confirmed' } };
          }
        }
        body.pos = { ...HOME };
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'travel', reached: true, pos: { ...HOME }, confirmed: 1, remaining: 0, effects: 'confirmed' } };
      }
      advanceTime(4_000);
      return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'tend', harvested: 4, confirmed: 4, remaining: 0, effects: 'confirmed' } };
    },
  });
  await authRig.core.call('connect', { profile: 'local' });
  const authRes = await authRig.core.call('run_script', {
    request_id: 'already-authorized-no-ask',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'go_home', playbook: 'travel', params: { to: HOME } },
        { id: 'harvest_1', playbook: 'tend', params: { action: 'harvest', crop: 'wheat', area: FARM1_AREA } },
      ],
    },
  });
  assert.equal(authRes.plan_state, 'completed');
  assert.equal(authRig.events.rows.filter((r) => r.event.type === 'enroute_opportunity_proposed').length, 0, 'authorized todo must not be re-asked');
  assert.equal(authRig.body.chatLines.length, 0);
});

test('Confirmation rules: rejects stranger/friend/other-owner/casual-chat; blocks cross-supersede & multi-subject ambiguity in both directions', async (t) => {
  const rig = makeRig(t, {
    owners: ['Alice', 'Bob'],
    friends: ['FriendA'],
    onStart(opts, { body, core, advanceTime }) {
      if (opts.playbook !== 'travel') throw new Error(`Unexpected playbook: ${opts.playbook}`);
      const lease = core.arbiter.lease;
      // Leg 0 near FARM1: Alice's activity binds proposal to Alice; test untrusted & other-owner rejections.
      body.pos = { x: 38, y: 64, z: 0 };
      advanceTime(1_000);
      assert.equal(lease?.onLegBoundary?.({
        legIndex: 0, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
        edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 25_000,
      }), 'continue');

      const wheatProp = core.ownerProposals.getPending('name:alice');
      assert.equal(wheatProp?.kind, 'enroute_opportunity');
      assert.equal(core.ownerProposals.getPending('name:bob'), null);

      // Stranger, friend, other bound owner (Bob), and casual chat fragments MUST NOT approve.
      body.playerChat('Stranger', '好');
      body.playerChat('FriendA', '收吧');
      body.playerChat('Bob', '行');
      body.playerChat('Bob', `确认 ${wheatProp.id}`);
      body.playerChat('Alice', '今天麦子长得真好');
      body.playerChat('Alice', '好不好啊');
      assert.equal(core.ownerProposals.getPending('name:alice')?.id, wheatProp.id, 'unauthorized or casual chat must leave proposal pending');

      body.pos = { ...HOME };
      return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'travel', reached: true, pos: { ...HOME }, confirmed: 1, remaining: 0, effects: 'confirmed' } };
    },
  });
  await rig.core.call('connect', { profile: 'local' });
  // Alice speaks in session so multi-owner attribution binds to Alice.
  rig.body.playerChat('Alice', '路上看看风景');
  const travelRes = await rig.core.call('run_script', {
    request_id: 'confirm-guards-1',
    pipeline: { op: 'start', steps: [{ id: 'go_home', playbook: 'travel', params: { to: HOME } }] },
  });
  const travelFinal = travelRes.plan_state === 'completed'
    ? travelRes
    : await rig.core.jobs.get(travelRes.job_id).done;
  assert.equal(travelFinal.plan_state, 'completed');
  assert.deepEqual(rig.launched.map((l) => l.playbook), ['travel']);

  // Direction A: wheat proposal superseded by protection_zone proposal for Alice.
  const protProp = await rig.core.call('memory', {
    action: 'protection',
    op: 'propose',
    player: 'Alice',
    label: '主屋',
    pos: { x: 100, y: 64, z: 0 },
    meta: { radius: 6, down: 2, up: 5 },
  });
  assert.equal(protProp.status, 'pending');
  assert.ok(protProp.superseded_proposal_id, 'protection proposal supersedes wheat proposal');

  // Stale bare "行", stale wheat reply "收吧", and multi-subject "保护区和麦子都行" MUST NOT confirm.
  rig.body.playerChat('Alice', '行');
  rig.body.playerChat('Alice', '收吧');
  rig.body.playerChat('Alice', '保护区和麦子都行');
  assert.equal(rig.core.ownerProposals.getPending('name:alice')?.id, protProp.proposal_id);
  const clarA = rig.events.rows.filter((r) => r.event.type === 'proposal_clarification');
  assert.ok(clarA.some((r) => r.event.reason === 'ambiguous_after_supersede'));
  assert.ok(clarA.some((r) => r.event.reason === 'ambiguous_multi_subject'));

  // Explicit "确认保护区" activates ONLY the protection zone (no harvest detour or session todo).
  rig.body.playerChat('Alice', '确认保护区');
  assert.equal(rig.core.ownerProposals.getPending('name:alice'), null);
  assert.equal(rig.blockPolicy.checkWrite({ action: 'dig', worldProfile: 'local', worldKey: WORLD_KEY, dimension: 'overworld', pos: { x: 100, y: 64, z: 0 }, isTargetEmpty: false }).allowed, false);
  assert.equal(rig.core.enrouteProposals.listSessionTodos().length, 0);

  // Direction B: opportunistic en-route scan MUST NOT clobber an active pending protection proposal;
  // and if an enroute proposal explicitly supersedes protection_zone, stale/generic replies are still blocked.
  const prot2 = await rig.core.call('memory', {
    action: 'protection',
    op: 'propose',
    player: 'Alice',
    label: '仓库',
    pos: { x: 10, y: 64, z: 10 },
    meta: { radius: 4, down: 2, up: 4 },
  });
  assert.equal(prot2.status, 'pending');
  const journey2 = rig.core.enrouteDetour.beginOrContinueJourney({
    originPos: ORIGIN, destinationPos: { x: 95, y: 64, z: 0 }, dimension: 'overworld',
    epoch: rig.core.epoch, stopGeneration: rig.core.stopLatch.stopGeneration,
  });
  rig.body.pos = { x: 40, y: 64, z: 0 };
  const blockedAuto = rig.core.enrouteProposals.observeAndMaybePropose({ journey: journey2 });
  assert.equal(blockedAuto, null, 'en-route scan must not silently supersede pending protection_zone proposal');
  assert.equal(rig.core.ownerProposals.getPending('name:alice')?.id, prot2.proposal_id);

  // Explicit cross-kind supersede via OwnerProposalManager still enforces ambiguity guards.
  const { proposal: wheat2 } = rig.core.ownerProposals.propose({
    ownerKey: 'name:alice',
    ownerName: 'Alice',
    worldKey: WORLD_KEY,
    worldVerified: true,
    dimension: 'overworld',
    epoch: rig.core.epoch,
    kind: 'enroute_opportunity',
    subject: '顺路收小麦',
    summary: '路过一片成熟小麦，要顺便收一下吗？',
    now: rig.getNow(),
    payload: {
      journeyId: journey2.journeyId,
      opportunityKey: `enroute:${journey2.journeyId}:wheat:44,64,4`,
      crop: 'wheat',
      dimension: 'overworld',
      area: FARM1_AREA,
      cropPositions: [{ x: 44, y: 64, z: 4 }, { x: 45, y: 64, z: 4 }, { x: 44, y: 64, z: 5 }, { x: 45, y: 64, z: 5 }],
      targetPos: { x: 44, y: 64, z: 4 },
      destinationPos: { x: 95, y: 64, z: 0 },
      estimatedWorkMs: 4_000,
      stopGeneration: rig.core.stopLatch.stopGeneration,
      invocation: { playbook: 'tend', params: { action: 'harvest', area: FARM1_AREA } },
    },
  });
  assert.equal(wheat2?.kind, 'enroute_opportunity');
  assert.equal(wheat2?.supersedesKind, 'protection_zone');

  rig.body.playerChat('Alice', '好');
  rig.body.playerChat('Alice', '确认保护区');
  rig.body.playerChat('Alice', '两个都行');
  assert.equal(rig.core.ownerProposals.getPending('name:alice')?.id, wheat2.id, 'ambiguous or stale protection reply must not confirm wheat');

  rig.body.playerChat('Alice', '收麦子吧');
  assert.equal(rig.core.ownerProposals.getPending('name:alice'), null);
  assert.equal(rig.blockPolicy.checkWrite({ action: 'dig', worldProfile: 'local', worldKey: WORLD_KEY, dimension: 'overworld', pos: { x: 10, y: 64, z: 10 }, isTargetEmpty: false }).allowed, true, 'superseded protection zone must remain inactive');
  assert.ok(rig.events.rows.some((r) => r.event.type === 'enroute_opportunity_approved' && r.event.proposal_id === wheat2.id));
});

test('Timely approval re-checks live scene, budget, and BlockWritePolicy: harvests once & resumes home; denies protected farmland; skips gone crop', async (t) => {
  // 1. Timely approval on mature wheat -> detours once, harvests, then resumes traveling to original HOME.
  let legStage = 0;
  const timelyRig = makeRig(t, {
    onStart(opts, { body, core, advanceTime }) {
      if (opts.playbook === 'travel') {
        const lease = core.arbiter.lease;
        if (legStage === 0) {
          legStage = 1;
          body.pos = { x: 36, y: 64, z: 0 };
          advanceTime(2_000);
          assert.equal(lease?.onLegBoundary?.({
            legIndex: 0, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
            edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 25_000,
          }), 'continue');
          // Owner replies timely while bot is still approaching the wheat field
          body.pos = { x: 40, y: 64, z: 0 };
          body.playerChat('Alice', '收吧');
          body.pos = { x: 44, y: 64, z: 0 };
          advanceTime(1_000);
          const d = lease?.onLegBoundary?.({
            legIndex: 1, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
            edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 22_000,
          });
          assert.equal(d, 'yield_for_detour', 'timely approval must arm bounded detour at leg boundary');
          return {
            state: 'ok', effects: 'confirmed',
            returned: { status: 'checkpoint', playbook: 'travel', reached: false, reason: 'enroute_detour_yield', pos: { ...body.pos }, effects: 'confirmed' },
          };
        }
        body.pos = { ...HOME };
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'travel', reached: true, pos: { ...HOME }, confirmed: 1, remaining: 0, effects: 'confirmed' } };
      }
      if (opts.playbook === 'tend') {
        advanceTime(4_000);
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'tend', harvested: 4, confirmed: 4, remaining: 0, effects: 'confirmed' } };
      }
      throw new Error(`Unexpected playbook: ${opts.playbook}`);
    },
  });
  await timelyRig.core.call('connect', { profile: 'local' });
  const timelyRes = await timelyRig.core.call('run_script', {
    request_id: 'timely-approve-1',
    pipeline: { op: 'start', steps: [{ id: 'go_home', playbook: 'travel', params: { to: HOME } }] },
  });
  assert.equal(timelyRes.plan_state, 'completed');
  assert.deepEqual(timelyRig.launched.map((l) => l.playbook), ['travel', 'tend', 'travel'], 'detours once then resumes travel to original destination');
  assert.deepEqual(timelyRig.body.pos, HOME);
  assert.equal(timelyRig.core.enrouteProposals.listSessionTodos().length, 0);

  // 2. Protected farmland activated AFTER proposal -> owner says "好" -> MUST BE DENIED by BlockWritePolicy!
  const protRig = makeRig(t, {
    onStart(opts, { body, core, advanceTime }) {
      if (opts.playbook !== 'travel') throw new Error(`Protected farmland must NEVER launch ${opts.playbook}`);
      const lease = core.arbiter.lease;
      body.pos = { x: 36, y: 64, z: 0 };
      advanceTime(2_000);
      assert.equal(lease?.onLegBoundary?.({
        legIndex: 0, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
        edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 25_000,
      }), 'continue');
      // Add confirmed protection covering FARM1 before owner approves
      protRig.blockPolicy.setWorldScope({ worldKey: WORLD_KEY, verified: true });
      protRig.blockPolicy.setWorldProtectionZones([{
        id: 'farm1-prot', worldKey: WORLD_KEY, dimension: 'overworld', label: '保护农田',
        min: { x: 40, y: 60, z: 0 }, max: { x: 50, y: 70, z: 10 },
      }]);
      body.pos = { x: 42, y: 64, z: 0 };
      body.playerChat('Alice', '好');
      assert.equal(lease?.onLegBoundary?.({
        legIndex: 1, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
        edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 22_000,
      }), 'continue');
      body.pos = { ...HOME };
      return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'travel', reached: true, pos: { ...HOME }, confirmed: 1, remaining: 0, effects: 'confirmed' } };
    },
  });
  await protRig.core.call('connect', { profile: 'local' });
  const protRes = await protRig.core.call('run_script', {
    request_id: 'timely-protected-deny',
    pipeline: { op: 'start', steps: [{ id: 'go_home', playbook: 'travel', params: { to: HOME } }] },
  });
  assert.equal(protRes.plan_state, 'completed');
  assert.deepEqual(protRig.launched.map((l) => l.playbook), ['travel']);
  assert.ok(protRig.events.rows.some((r) => r.event.type === 'enroute_opportunity_denied' && r.event.reason === 'protected_region'));
  assert.equal(protRig.core.enrouteProposals.listSessionTodos().length, 0);

  // 3. Crop harvested/gone before owner approves -> live re-check SKIPS cleanly without detouring.
  const goneRig = makeRig(t, {
    onStart(opts, { body, core, advanceTime }) {
      if (opts.playbook !== 'travel') throw new Error(`Gone crop must NEVER launch ${opts.playbook}`);
      const lease = core.arbiter.lease;
      body.pos = { x: 36, y: 64, z: 0 };
      advanceTime(2_000);
      assert.equal(lease?.onLegBoundary?.({
        legIndex: 0, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
        edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 25_000,
      }), 'continue');
      seedFarm(body, FARM1_AREA, { block: 'air' });
      body.pos = { x: 42, y: 64, z: 0 };
      body.playerChat('Alice', '好');
      assert.equal(lease?.onLegBoundary?.({
        legIndex: 1, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
        edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 22_000,
      }), 'continue');
      body.pos = { ...HOME };
      return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'travel', reached: true, pos: { ...HOME }, confirmed: 1, remaining: 0, effects: 'confirmed' } };
    },
  });
  await goneRig.core.call('connect', { profile: 'local' });
  const goneRes = await goneRig.core.call('run_script', {
    request_id: 'timely-gone-skip',
    pipeline: { op: 'start', steps: [{ id: 'go_home', playbook: 'travel', params: { to: HOME } }] },
  });
  assert.equal(goneRes.plan_state, 'completed');
  assert.deepEqual(goneRig.launched.map((l) => l.playbook), ['travel']);
  assert.ok(goneRig.events.rows.some((r) => r.event.type === 'enroute_opportunity_skipped' && r.event.reason === 'target_state_changed'));
});

