import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { DaemonCore, EventLog } from '#dist/daemon/index.js';
import { BlockWritePolicy, OwnerRegistry } from '#dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const WORLD_KEY = 'world-enroute-49-late';
const ORIGIN = { x: 0, y: 64, z: 0 };
const HOME = { x: 100, y: 64, z: 0 };
const FARM1_AREA = { min: { x: 44, y: 63, z: 4 }, max: { x: 45, y: 63, z: 5 } };

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-ovo-enroute49-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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
  worldKey = WORLD_KEY,
  seedHex = '0123456789abcdef',
  memoryDir = null,
  onStart,
} = {}) {
  let now = 400_000;
  const clock = () => now;
  const events = new EventLog({ clock });
  const blockPolicy = new BlockWritePolicy();
  const body = new FakeBodyAdapter({
    position,
    inventory: { iron_pickaxe: 1, raw_iron: 16, wheat_seeds: 8 },
    blockPolicy,
  });
  body.getWorldFingerprint = () => seedHex;
  seedFarm(body, FARM1_AREA, { age: 7 });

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
    owners: new OwnerRegistry({ owners, authMode: 'offline' }),
    profileMeta: new Map([['local', worldKey ? { worldKey } : {}]]),
    memoryDir,
    tracePath: null,
    metricsPath: null,
    ambientChat: false,
  });
  t.after(() => core.close());

  return { core, body, events, launched, blockPolicy, advanceTime: (ms) => { now += ms; } };
}

test('Late approval creates single online-session-only todo without backtracking; duplicate replies stay idempotent; disconnect & restart clear it', async (t) => {
  const dir = makeTempDir(t);
  const rig = makeRig(t, {
    memoryDir: dir,
    onStart(opts, { body, core, advanceTime }) {
      if (opts.playbook !== 'travel') throw new Error(`Late approval must NEVER backtrack or launch ${opts.playbook}`);
      const lease = core.arbiter.lease;
      // Leg 0: discover & ask near x=36
      body.pos = { x: 36, y: 64, z: 0 };
      advanceTime(2_000);
      assert.equal(lease?.onLegBoundary?.({
        legIndex: 0, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
        edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 25_000,
      }), 'continue');
      // Leg 1: bot has walked well past FARM1 (x=76 -> behindBlocks > 6)
      body.pos = { x: 76, y: 64, z: 0 };
      advanceTime(6_000);
      // Owner replies LATE while bot is already at x=76, plus sends duplicate confirmations
      body.playerChat('Alice', '好');
      body.playerChat('Alice', '收吧');
      body.playerChat('Alice', '确认');
      assert.equal(lease?.onLegBoundary?.({
        legIndex: 1, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
        edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 18_000,
      }), 'continue', 'late approval must never trigger backtracking yield');
      body.pos = { ...HOME };
      return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'travel', reached: true, pos: { ...HOME }, confirmed: 1, remaining: 0, effects: 'confirmed' } };
    },
  });

  await rig.core.call('connect', { profile: 'local' });
  const res = await rig.core.call('run_script', {
    request_id: 'late-approval-1',
    pipeline: { op: 'start', steps: [{ id: 'go_home', playbook: 'travel', params: { to: HOME } }] },
  });
  assert.equal(res.plan_state, 'completed');
  assert.deepEqual(rig.launched.map((l) => l.playbook), ['travel']);
  assert.deepEqual(rig.body.pos, HOME);

  // Strictly ONE online-session-only todo exposed via status() and events.
  const statusOnline = await rig.core.call('status', {});
  assert.equal(statusOnline.session_todos?.length, 1);
  assert.equal(statusOnline.session_todos[0].session_only, true);
  assert.equal(statusOnline.session_todos[0].crop, 'wheat');
  assert.equal(statusOnline.session_todos[0].reason, 'missed_backtrack');
  assert.equal(rig.events.rows.filter((r) => r.event.type === 'enroute_session_todo_created').length, 1);
  assert.ok(rig.events.rows.some((r) => r.event.type === 'proposal_reply_rejected' && r.event.reason === 'already_confirmed'));

  // Disconnect & reconnect clears session-only todo completely and never auto-starts it.
  await rig.core.call('disconnect', {});
  await rig.core.call('connect', { profile: 'local' });
  const statusAfterReconnect = await rig.core.call('status', {});
  assert.equal(statusAfterReconnect.session_todos, undefined);
  assert.equal(rig.core.enrouteProposals.listSessionTodos().length, 0);
  assert.deepEqual(rig.launched.map((l) => l.playbook), ['travel']);
  await rig.core.close();

  // Daemon restart on the same memoryDir must NEVER restore the session-only todo from disk.
  const restarted = makeRig(t, {
    memoryDir: dir,
    onStart() { throw new Error('Restart must never auto-launch session-only todo'); },
  });
  await restarted.core.call('connect', { profile: 'local' });
  const statusRestart = await restarted.core.call('status', {});
  assert.equal(statusRestart.session_todos, undefined);
  assert.equal(restarted.launched.length, 0);
});

test('Owner chat "停" and MCP stop block stale/late approvals from restarting actions or creating detours/todos', async (t) => {
  // 1. Owner chat "停" mid-travel cancels pending proposal; stale "好"/"收吧" after stop cannot restart or create todo.
  const gate1 = Promise.withResolvers();
  const rig1 = makeRig(t, {
    onStart(opts, { body, core, advanceTime }) {
      if (opts.playbook !== 'travel') throw new Error(`Stopped daemon must not launch ${opts.playbook}`);
      const lease = core.arbiter.lease;
      body.pos = { x: 36, y: 64, z: 0 };
      advanceTime(2_000);
      lease?.onLegBoundary?.({
        legIndex: 0, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
        edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 25_000,
      });
      return {
        done: gate1.promise,
        stop() { gate1.resolve({ state: 'stopped', effects: 'confirmed', reason: 'stopped' }); },
      };
    },
  });
  await rig1.core.call('connect', { profile: 'local' });
  const ack1 = await rig1.core.call('run_script', {
    request_id: 'stop-chat-1',
    sync_wait_ms: 0,
    pipeline: { op: 'start', steps: [{ id: 'go_home', playbook: 'travel', params: { to: HOME } }] },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rig1.core.ownerProposals.getPending('name:alice')?.kind, 'enroute_opportunity');

  // Owner shouts "停"
  rig1.body.playerChat('Alice', '停');
  const stoppedReceipt = await rig1.core.jobs.get(ack1.job_id).done;
  assert.equal(stoppedReceipt.state, 'stopped');
  assert.equal(rig1.core.stopLatch.halted, true);
  assert.equal(rig1.core.ownerProposals.getPending('name:alice'), null);

  // Stale approvals after stop MUST NOT restart anything or create session todos.
  rig1.body.playerChat('Alice', '好');
  rig1.body.playerChat('Alice', '收吧');
  assert.equal(rig1.core.enrouteProposals.listSessionTodos().length, 0);
  assert.deepEqual(rig1.launched.map((l) => l.playbook), ['travel']);

  // 2. MCP stop({}) also cancels pending en-route proposal and blocks stale approval.
  const gate2 = Promise.withResolvers();
  const rig2 = makeRig(t, {
    onStart(opts, { body, core, advanceTime }) {
      const lease = core.arbiter.lease;
      body.pos = { x: 36, y: 64, z: 0 };
      advanceTime(2_000);
      lease?.onLegBoundary?.({
        legIndex: 0, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
        edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 25_000,
      });
      return {
        done: gate2.promise,
        stop() { gate2.resolve({ state: 'stopped', effects: 'confirmed', reason: 'stopped' }); },
      };
    },
  });
  await rig2.core.call('connect', { profile: 'local' });
  const ack2 = await rig2.core.call('run_script', {
    request_id: 'stop-mcp-1',
    sync_wait_ms: 0,
    playbook: 'travel',
    params: { to: HOME },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(rig2.core.ownerProposals.getPending('name:alice')?.kind, 'enroute_opportunity');
  await rig2.core.call('stop', {});
  await rig2.core.jobs.get(ack2.job_id).done;
  rig2.body.playerChat('Alice', '收麦子吧');
  assert.equal(rig2.core.enrouteProposals.listSessionTodos().length, 0);
  assert.deepEqual(rig2.launched.map((l) => l.playbook), ['travel']);
});

test('Separation from soft-yield & standalone travel detour: real directive "别走了，来这边" soft-yields; standalone travel executes timely harvest; unverified world does not propose', async (t) => {
  // 1. Real directive "别走了，来这边" while proposal is pending MUST trigger owner soft-yield (not swallowed by proposal handler).
  let softYieldHits = 0;
  const gate = Promise.withResolvers();
  const dirRig = makeRig(t, {
    onStart(opts, { body, core, advanceTime }) {
      const lease = core.arbiter.lease;
      body.pos = { x: 36, y: 64, z: 0 };
      advanceTime(2_000);
      lease?.onLegBoundary?.({
        legIndex: 0, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
        edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 25_000,
      });
      return {
        done: gate.promise,
        stop() { gate.resolve({ state: 'stopped', effects: 'confirmed', reason: 'stopped' }); },
        softYield() {
          softYieldHits += 1;
          gate.resolve({ state: 'stopped', effects: 'confirmed', reason: 'owner_query_yield' });
        },
      };
    },
  });
  await dirRig.core.call('connect', { profile: 'local' });
  const travelAck = await dirRig.core.call('run_script', {
    request_id: 'directive-vs-proposal-1',
    sync_wait_ms: 0,
    playbook: 'travel',
    params: { to: HOME },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(dirRig.core.ownerProposals.getPending('name:alice')?.kind, 'enroute_opportunity');
  dirRig.body.playerChat('Alice', '别走了，来这边');
  const yielded = await dirRig.core.jobs.get(travelAck.job_id).done;
  assert.equal(softYieldHits, 1, 'real new owner directive must trigger soft-yield');
  assert.equal(yielded.state, 'stopped');
  assert.equal(dirRig.core.stopLatch.halted, false, 'replacement directive yields instead of emergency stop');

  // 2. Standalone (non-pipeline) travel with timely approval executes bounded harvest once and resumes to HOME.
  let standaloneStage = 0;
  const qRig = makeRig(t, {
    onStart(opts, { body, core, advanceTime }) {
      if (opts.playbook === 'travel') {
        const lease = core.arbiter.lease;
        if (standaloneStage === 0) {
          standaloneStage = 1;
          body.pos = { x: 36, y: 64, z: 0 };
          advanceTime(2_000);
          assert.equal(lease?.onLegBoundary?.({
            legIndex: 0, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
            edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 25_000,
          }), 'continue');
          body.pos = { x: 40, y: 64, z: 0 };
          body.playerChat('Alice', '顺路收麦子');
          body.pos = { x: 44, y: 64, z: 0 };
          advanceTime(1_000);
          assert.equal(lease?.onLegBoundary?.({
            legIndex: 1, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
            edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 22_000,
          }), 'yield_for_detour');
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
      throw new Error(`Unexpected: ${opts.playbook}`);
    },
  });
  await qRig.core.call('connect', { profile: 'local' });
  const qRes = await qRig.core.call('run_script', {
    request_id: 'standalone-timely-detour',
    playbook: 'travel',
    params: { to: HOME },
  });
  assert.equal(qRes.state, 'ok');
  assert.deepEqual(qRig.launched.map((l) => l.playbook), ['travel', 'tend', 'travel']);
  assert.deepEqual(qRig.body.pos, HOME);

  // 3. Unverified loopback world (no worldKey, no seedHex) must NOT create en-route proposals.
  const unvRig = makeRig(t, {
    worldKey: null,
    seedHex: null,
    onStart(opts, { body, core, advanceTime }) {
      const lease = core.arbiter.lease;
      body.pos = { x: 40, y: 64, z: 0 };
      advanceTime(2_000);
      assert.equal(lease?.onLegBoundary?.({
        legIndex: 0, pos: { ...body.pos }, originPos: ORIGIN, destinationPos: HOME,
        edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 25_000,
      }), 'continue');
      body.pos = { ...HOME };
      return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'travel', reached: true, pos: { ...HOME }, confirmed: 1, remaining: 0, effects: 'confirmed' } };
    },
  });
  await unvRig.core.call('connect', { profile: 'local' });
  const unvRes = await unvRig.core.call('run_script', {
    request_id: 'unverified-world-no-propose',
    pipeline: { op: 'start', steps: [{ id: 'go_home', playbook: 'travel', params: { to: HOME } }] },
  });
  assert.equal(unvRes.plan_state, 'completed');
  assert.equal(unvRig.events.rows.filter((r) => r.event.type === 'enroute_opportunity_proposed').length, 0);
});
