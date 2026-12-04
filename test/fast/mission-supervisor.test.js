import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MissionSupervisor,
  buildCompactEscalationReceipt,
  resolveAvoidHeading,
  suggestEscalationDecision,
} from '../../dist/daemon/mission-supervisor.js';
import { ContractError, ERROR_CODES as E, normalizeRunScriptInvocation, validateCapabilityArgs } from '../../dist/contracts/index.js';
import { loadPlaybookRuntime } from '../../dist/runner/playbook-loader.js';
import { ScriptRunner } from '../../dist/runner/index.js';
import { PLAYBOOK_MODULES, createHelpers } from '../../dist/runner/playbooks/index.js';
import { DaemonCore } from '../../dist/daemon/index.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';

test('P1-3 resolveAvoidHeading & MissionSupervisor make_room recovery canonicalize yaw/vectors to { x, z }', async () => {
  const fromSnap = resolveAvoidHeading(null, { yaw: 0 });
  assert.deepEqual(fromSnap, { x: 0, z: -1 });
  assert.equal(Object.is(fromSnap.x, 0), true);
  assert.deepEqual(
    validateCapabilityArgs('mc.drop', { auto: true, stepAway: true, avoidHeading: fromSnap }).avoidHeading,
    { x: 0, z: -1 }
  );

  const fromYawObj = resolveAvoidHeading({ avoidHeading: { yaw: Math.PI / 2 } }, { yaw: 0 });
  assert.deepEqual(fromYawObj, {
    x: -Math.sin(Math.PI / 2) || 0,
    z: -Math.cos(Math.PI / 2) || 0,
  });
  assert.ok(validateCapabilityArgs('mc.drop', { auto: true, stepAway: true, avoidHeading: fromYawObj }).avoidHeading);

  const fromDxDz = resolveAvoidHeading({ workHeading: { dx: 1, dz: -0 } }, null);
  assert.deepEqual(fromDxDz, { x: 1, z: 0 });
  assert.equal(Object.is(fromDxDz.z, 0), true);

  assert.deepEqual(resolveAvoidHeading({ checkpoint: { avoidHeading: 0 } }, null), { x: 0, z: -1 });

  for (const invalid of [
    [{ avoidHeading: { x: 0, z: 0 } }, null],
    [{ avoidHeading: { yaw: 0, x: 1, z: 0 } }, null],
    [{ avoidHeading: { x: 1, z: 0, y: 0 } }, null],
    [{ avoidHeading: { x: 1, dz: 0 } }, null],
    [null, { yaw: NaN }],
    [null, null],
  ]) {
    assert.equal(resolveAvoidHeading(invalid[0], invalid[1]), undefined, JSON.stringify(invalid));
  }

  const segmentCalls = [];
  let gatherCalls = 0;
  let emptySlots = 4;
  const supervisor = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        segmentCalls.push({ playbook: opts.playbook, params: opts.params });
        if (opts.playbook === 'gather') {
          gatherCalls += 1;
          if (gatherCalls === 1) {
            emptySlots = 0;
            return {
              state: 'ok',
              elapsed_ms: 5,
              api_calls: 2,
              effects: 'confirmed',
              stdout: '',
              stderr: '',
              returned: { status: 'blocked', reason: 'inventory_full', confirmed: { coal: 2 }, remaining: 6 },
              truncated: {},
            };
          }
          return {
            state: 'ok',
            elapsed_ms: 5,
            api_calls: 2,
            effects: 'confirmed',
            stdout: '',
            stderr: '',
            returned: { status: 'ok', confirmed: { coal: 6 }, remaining: 0 },
            truncated: {},
          };
        }
        emptySlots = 4;
        return {
          state: 'ok',
          elapsed_ms: 5,
          api_calls: 2,
          effects: 'confirmed',
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: 1, remaining: 0 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({
      snapshot: () => ({ health: 20, food: 20, emptySlots, yaw: 0, inventory: {}, pos: { x: 0, y: 64, z: 0 } }),
      toolSnapshot: () => ({}),
    }),
    getPolicy: () => ({ allowAutoDrop: true, keepItems: [] }),
  });

  const res = await supervisor.start({
    playbook: 'gather',
    params: { item: 'coal', net_gain: 8 },
  }, { dispatch: async () => ({}) }).done;

  assert.equal(res.state, 'ok');
  assert.deepEqual(segmentCalls.map((c) => c.playbook), ['gather', 'transfer', 'gather']);
  assert.equal(segmentCalls[1].params.mode, 'make_room');
  assert.deepEqual(segmentCalls[1].params.avoidHeading, { x: 0, z: -1 });
  assert.deepEqual(
    validateCapabilityArgs('mc.drop', {
      auto: true,
      stepAway: true,
      avoidHeading: segmentCalls[1].params.avoidHeading,
    }).avoidHeading,
    { x: 0, z: -1 }
  );
});

test('P1-7 MissionSupervisor segDispatch refuses dispatches past missionDeadlineMono and on stop without forwarding or consuming budget', async () => {
  const forwarded = [];
  const caughtErrors = [];
  let checkpointBudgetAfter = null;

  const deadlineSupervisor = new MissionSupervisor({
    wallMs: 30,
    maxWriteCalls: 10,
    maxReadCalls: 10,
    getRunner: () => ({
      start(opts) {
        const task = Promise.withResolvers();
        setTimeout(async () => {
          try {
            await opts.dispatch('mc.dig', { pos: { x: 1, y: 64, z: 0 } });
          } catch (err) {
            caughtErrors.push({ cap: 'mc.dig', code: err?.code, message: err?.message });
          }
          try {
            await opts.dispatch('mc.observe', { what: 'state' });
          } catch (err) {
            caughtErrors.push({ cap: 'mc.observe', code: err?.code, message: err?.message });
          }
          checkpointBudgetAfter = { ...opts.runtimeCtx.checkpoint.budget };
          // Even if the runner tries to return ok after catching dispatch TIMEOUT, supervisor must halt with TIMEOUT.
          task.resolve({
            state: 'ok',
            effects: 'confirmed',
            api_calls: 0,
            stdout: '',
            stderr: '',
            returned: { status: 'ok' },
            truncated: {},
          });
        }, 55);
        return {
          pid: 1,
          done: task.promise,
          stop() {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10 }) }),
    getPolicy: () => ({}),
  });

  const deadlineRes = await deadlineSupervisor.start(
    { playbook: 'survey', params: {} },
    {
      dispatch: async (cap, args) => {
        forwarded.push({ cap, args });
        return { effects: 'confirmed' };
      },
    }
  ).done;

  assert.equal(forwarded.length, 0);
  assert.equal(caughtErrors.length, 2);
  assert.deepEqual(caughtErrors.map((e) => e.code), [E.TIMEOUT, E.TIMEOUT]);
  assert.match(caughtErrors[0].message, /30ms/);
  assert.equal(checkpointBudgetAfter.usedWriteCalls, 0);
  assert.equal(checkpointBudgetAfter.usedReadCalls, 0);
  assert.equal(deadlineRes.state, 'error');
  assert.equal(deadlineRes.error.code, E.TIMEOUT);

  // Stopping a mission causes segDispatch to reject with INTERRUPTED before incrementing budget or forwarding.
  const stopForwarded = [];
  let stopDispatchErr = null;
  let stopBudgetSnapshot = null;
  const stopSupervisor = new MissionSupervisor({
    wallMs: 5000,
    maxWriteCalls: 10,
    maxReadCalls: 10,
    getRunner: () => ({
      start(opts) {
        const task = Promise.withResolvers();
        return {
          pid: 2,
          done: task.promise,
          stop() {
            try {
              opts.dispatch('mc.dig', { pos: { x: 2, y: 64, z: 0 } });
            } catch (err) {
              stopDispatchErr = err;
            }
            stopBudgetSnapshot = { ...opts.runtimeCtx.checkpoint.budget };
            task.resolve({ state: 'stopped', effects: 'confirmed', api_calls: 0, stdout: '', stderr: '', returned: null, truncated: {} });
            return task.promise;
          },
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10 }) }),
    getPolicy: () => ({}),
  });

  const handle = stopSupervisor.start(
    { playbook: 'survey', params: {} },
    { dispatch: async (cap) => { stopForwarded.push(cap); return {}; } }
  );
  await new Promise((r) => setTimeout(r, 10));
  const stopRes = await handle.stop();
  assert.equal(stopRes.state, 'stopped');
  assert.equal(stopForwarded.length, 0);
  assert.equal(stopDispatchErr?.code, E.INTERRUPTED);
  assert.equal(stopBudgetSnapshot.usedWriteCalls, 0);
});

test('P1-7 MissionSupervisor preserves segment-local TIMEOUT before missionDeadlineMono without mislabeling as mission wall-clock timeout', async () => {
  const supervisor = new MissionSupervisor({
    wallMs: 5000,
    getRunner: () => ({
      async run() {
        return {
          state: 'error',
          error: { code: E.TIMEOUT, message: 'Navigation segment timed out', retryable: true },
          effects: 'none',
          api_calls: 3,
          stdout: '',
          stderr: '',
          returned: null,
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10 }) }),
    getPolicy: () => ({}),
  });

  const res = await supervisor.start(
    { playbook: 'travel', params: { to: { x: 100, y: 64, z: 0 } } },
    { dispatch: async () => ({}) }
  ).done;

  assert.equal(res.state, 'error');
  assert.equal(res.error.code, E.TIMEOUT);
  assert.equal(res.error.message, 'Navigation segment timed out');
  assert.equal(res.returned.status, 'escalate');
  assert.equal(res.returned.reason, E.TIMEOUT);

  // Also verify a recoverable segment that carries a local TIMEOUT error still proceeds to recovery before deadline.
  const calls = [];
  let recEmptySlots = 4;
  const recoverSupervisor = new MissionSupervisor({
    wallMs: 5000,
    getRunner: () => ({
      async run(opts) {
        calls.push(opts.playbook);
        if (opts.playbook === 'gather' && calls.length === 1) {
          recEmptySlots = 0;
          return {
            state: 'ok',
            error: { code: E.TIMEOUT, message: 'Sub-step timed out', retryable: true },
            effects: 'none',
            api_calls: 1,
            stdout: '',
            stderr: '',
            returned: { status: 'blocked', reason: 'inventory_full' },
            truncated: {},
          };
        }
        if (opts.playbook === 'transfer') recEmptySlots = 4;
        return {
          state: 'ok',
          effects: 'confirmed',
          api_calls: 1,
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: 1, remaining: 0 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: recEmptySlots, yaw: 0, inventory: {} }) }),
    getPolicy: () => ({ allowAutoDrop: true, keepItems: [] }),
  });

  const recRes = await recoverSupervisor.start(
    { playbook: 'gather', params: { item: 'coal', net_gain: 1 } },
    { dispatch: async () => ({}) }
  ).done;
  assert.equal(recRes.state, 'ok');
  assert.deepEqual(calls, ['gather', 'transfer', 'gather']);
});

test('P2-3a loadPlaybookRuntime lazily evaluates __PLAYBOOK_FACTORIES on demand and caches loaded modules', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-ovo-p23a-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });

  writeFileSync(join(dir, 'survey.js'), `
    globalThis.__pbInitCounts = globalThis.__pbInitCounts || Object.create(null);
    globalThis.__pbInitCounts.survey = (globalThis.__pbInitCounts.survey || 0) + 1;
    export const META = Object.freeze({ id: 'survey', version: 2 });
    export async function run(params) {
      return { status: 'ok', playbook: 'survey', initCount: globalThis.__pbInitCounts.survey, q: params.q ?? null };
    }
  `, 'utf8');

  // Valid JS syntax, but throws synchronously if module initializer runs eagerly!
  writeFileSync(join(dir, 'gather.js'), `
    globalThis.__pbInitCounts = globalThis.__pbInitCounts || Object.create(null);
    globalThis.__pbInitCounts.gather = (globalThis.__pbInitCounts.gather || 0) + 1;
    throw new Error('gather-eval-boom');
    export const META = Object.freeze({ id: 'gather', version: 2 });
    export async function run() { return { status: 'ok' }; }
  `, 'utf8');

  // Syntax error override: compile-time error when requested, stubbed lazily otherwise.
  writeFileSync(join(dir, 'place.js'), `
    export async function run() { const = 1; }
  `, 'utf8');

  const rt = loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  assert.match(rt.preloadCode, /__PLAYBOOK_FACTORIES/);
  assert.match(rt.preloadCode, /__PLAYBOOK_CACHE/);
  assert.match(rt.preloadCode, /function __loadPlaybook\(id\)/);
  assert.doesNotMatch(rt.preloadCode, /const __PLAYBOOKS\b/);
  assert.ok(rt.overrideErrors.place);

  // Broken requestedPlaybook === id still throws at compile time.
  assert.throws(() => loadPlaybookRuntime({ overrideDir: dir, playbook: 'place' }), { code: E.BAD_ARGUMENT });

  const runner = new ScriptRunner({ wallMs: 5000, overrideDir: dir });
  t.after(() => runner.close());

  // 1. Running survey succeeds without triggering gather's top-level runtime throw.
  const surveyRes = await runner.run({ playbook: 'survey', params: { q: 'lazy' } }, () => ({}));
  assert.equal(surveyRes.state, 'ok', JSON.stringify(surveyRes.error));
  assert.equal(surveyRes.returned.initCount, 1);
  assert.equal(surveyRes.returned.q, 'lazy');

  // 2. Inside a fresh realm, inspect init counts before/after lib.meta, lib.run (cached), broken lib.meta/run, and gather throw.
  const inspectRes = await runner.run({
    includePlaybooks: true,
    code: `
      const before = { ...(globalThis.__pbInitCounts || {}) };
      const meta1 = lib.meta('survey');
      const afterMeta = { ...(globalThis.__pbInitCounts || {}) };
      const run1 = await lib.run('survey', { q: 'cached' });
      const afterRun = { ...(globalThis.__pbInitCounts || {}) };
      const brokenMeta = lib.meta('place');
      let brokenRunErr = null;
      try { await lib.run('place'); } catch (e) { brokenRunErr = e.message; }
      let gatherErr = null;
      try { await lib.run('gather'); } catch (e) { gatherErr = e.message; }
      return {
        before,
        meta1,
        afterMeta,
        run1,
        afterRun,
        brokenMeta,
        brokenRunErr,
        gatherErr,
        gatherCount: globalThis.__pbInitCounts?.gather ?? 0,
      };
    `,
  }, () => ({}));

  assert.equal(inspectRes.state, 'ok', JSON.stringify(inspectRes.error));
  assert.deepEqual(inspectRes.returned.before, {});
  assert.deepEqual(inspectRes.returned.meta1, { id: 'survey', version: 2, overridden: true });
  assert.deepEqual(inspectRes.returned.afterMeta, { survey: 1 });
  assert.equal(inspectRes.returned.run1.initCount, 1);
  assert.deepEqual(inspectRes.returned.afterRun, { survey: 1 });
  assert.deepEqual(inspectRes.returned.brokenMeta, { id: 'place', version: 1, broken: true, overridden: false });
  assert.match(inspectRes.returned.brokenRunErr, /Invalid playbook override "place"/);
  assert.equal(inspectRes.returned.gatherErr, 'gather-eval-boom');
  assert.equal(inspectRes.returned.gatherCount, 1);
});

test('W3-4 MissionSupervisor bookState round-trips bounded <=1KB and decrements net_gain/maxBreakBudget without double-counting', async () => {
  const seen = [];
  let gatherCall = 0;
  let emptySlots = 4;
  const hugeClusters = Array.from({ length: 80 }, (_, i) => `${i},64,${i}_extra_cluster_key`);
  const hugeDrops = Array.from({ length: 80 }, (_, i) => 1000 + i);

  const supervisor = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        seen.push({
          playbook: opts.playbook,
          params: structuredClone(opts.params),
          bookState: opts.runtimeCtx?.checkpoint?.bookState
            ? structuredClone(opts.runtimeCtx.checkpoint.bookState)
            : undefined,
        });
        if (opts.playbook === 'gather') {
          gatherCall++;
          if (gatherCall === 1) {
            emptySlots = 0;
            return {
              state: 'ok',
              effects: 'confirmed',
              api_calls: 2,
              stdout: '',
              stderr: '',
              returned: {
                status: 'blocked',
                reason: 'inventory_full',
                confirmed: { raw_iron: 3 },
                remaining: 7,
                checkpoint: {
                  bookState: {
                    failedClusters: hugeClusters,
                    failedDropIds: hugeDrops,
                    blocksBrokenUsed: 6,
                  },
                },
              },
              truncated: {},
            };
          }
          if (gatherCall === 2) {
            // Return top-level bookState with cumulative blocksBrokenUsed = 11 (6 prior + 5 this segment).
            return {
              state: 'ok',
              effects: 'confirmed',
              api_calls: 2,
              stdout: '',
              stderr: '',
              returned: {
                status: 'checkpoint',
                confirmed: { raw_iron: 4 },
                remaining: 3,
                bookState: {
                  failedClusters: ['new_cluster'],
                  failedDropIds: [9999],
                  blocksBrokenUsed: 11,
                },
              },
              truncated: {},
            };
          }
          return {
            state: 'ok',
            effects: 'confirmed',
            api_calls: 2,
            stdout: '',
            stderr: '',
            returned: { status: 'ok', confirmed: { raw_iron: 3 }, remaining: 0 },
            truncated: {},
          };
        }
        emptySlots = 4;
        return {
          state: 'ok',
          effects: 'confirmed',
          api_calls: 1,
          stdout: '',
          stderr: '',
          returned: { status: 'ok' },
          truncated: {},
        };
      },
    }),
    getBody: () => ({
      snapshot: () => ({ health: 20, food: 20, emptySlots, yaw: 0, inventory: {}, pos: { x: 0, y: 64, z: 0 } }),
      toolSnapshot: () => ({}),
    }),
    getPolicy: () => ({ allowAutoDrop: true, keepItems: [] }),
  });

  const res = await supervisor.start({
    playbook: 'gather',
    params: { item: 'raw_iron', net_gain: 10, maxBreakBudget: 20 },
  }, { dispatch: async () => ({}) }).done;

  assert.equal(res.state, 'ok');
  assert.deepEqual(seen.map((s) => s.playbook), ['gather', 'transfer', 'gather', 'gather']);
  // Recovery segment does not receive primary bookState.
  assert.equal(seen[1].bookState, undefined);
  // 2nd gather segment gets bounded <=1KB bookState, decremented net_gain (7), and original maxBreakBudget ceiling (20) so gather does not double-subtract blocksBrokenUsed (6).
  assert.ok(seen[2].bookState);
  assert.ok(Buffer.byteLength(JSON.stringify(seen[2].bookState), 'utf8') <= 1024);
  assert.equal(seen[2].bookState.blocksBrokenUsed, 6);
  assert.equal(seen[2].params.net_gain, 7);
  assert.equal(seen[2].params.maxBreakBudget, 20);
  // 3rd gather segment gets cumulative blocksBrokenUsed=11 (NOT 6+11=17) alongside original maxBreakBudget=20 (9 breaks remaining), net_gain = 3.
  assert.ok(seen[3].bookState);
  assert.ok(Buffer.byteLength(JSON.stringify(seen[3].bookState), 'utf8') <= 1024);
  assert.equal(seen[3].bookState.blocksBrokenUsed, 11);
  assert.ok(seen[3].bookState.failedClusters.includes('new_cluster'));
  assert.ok(seen[3].bookState.failedDropIds.includes(9999));
  assert.equal(seen[3].params.net_gain, 3);
  assert.equal(seen[3].params.maxBreakBudget, 20);
  assert.deepEqual(res.returned.confirmed, { raw_iron: 10 });
});

test('gather tool recovery carries the requested durability reserve into sustain', async () => {
  for (const [reported, expected] of [[12, 12], [undefined, 6], [0, undefined]]) {
    const calls = [];
    const supervisor = new MissionSupervisor({
      getRunner: () => ({
        async run({ playbook, params }) {
          calls.push({ playbook, params });
          const returned = calls.length === 1
            ? { status: 'escalate', reason: 'needs_tool', minToolTier: 3, minDurability: reported, remaining: 1 }
            : { status: 'ok', confirmed: playbook === 'sustain' ? 1 : { diamond: 1 }, remaining: 0 };
          return { state: 'ok', effects: 'confirmed', returned };
        },
      }),
      getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }) }),
      getPolicy: () => ({}),
    });
    const result = await supervisor.start({
      playbook: 'gather', params: { item: 'diamond', net_gain: 1, minDurability: 6, allowToolCraft: false },
    }, { dispatch: async () => ({}) }).done;
    assert.equal(result.state, 'ok');
    assert.deepEqual(calls.map(({ playbook }) => playbook), ['gather', 'sustain', 'gather']);
    assert.deepEqual(calls[1].params, {
      needs: ['tool'], minToolTier: 3, allowChestSearch: true, maxCrafts: 0,
      ...(expected !== undefined && { minDurability: expected }),
    });
  }
});

test('W3-4 MissionSupervisor forwards minToolTier + allowChestSearch and pre-checks unauthorized diamonds before sustain', async () => {
  // 1. Iron tier tool need forwards toolItem, minToolTier, and allowChestSearch: true to sustain.
  const ironCalls = [];
  const ironSupervisor = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        ironCalls.push({ playbook: opts.playbook, params: structuredClone(opts.params) });
        if (opts.playbook === 'gather' && ironCalls.length === 1) {
          return {
            state: 'ok',
            effects: 'none',
            api_calls: 2,
            stdout: '',
            stderr: '',
            returned: { status: 'escalate', reason: 'needs_tool', toolItem: 'iron_pickaxe', minToolTier: 3, remaining: 4 },
            truncated: {},
          };
        }
        return {
          state: 'ok',
          effects: 'confirmed',
          api_calls: 2,
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: { diamond: 4 }, remaining: 0 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({}),
  });
  const ironRes = await ironSupervisor.start({ playbook: 'gather', params: { item: 'diamond_ore', net_gain: 4 } }, { dispatch: async () => ({}) }).done;
  assert.equal(ironRes.state, 'ok');
  assert.deepEqual(ironCalls.map((c) => c.playbook), ['gather', 'sustain', 'gather']);
  assert.equal(ironCalls[1].params.toolItem, 'iron_pickaxe');
  assert.equal(ironCalls[1].params.minToolTier, 3);
  assert.equal(ironCalls[1].params.allowChestSearch, true);

  // 2. Obsidian / tier-4 tool need without allowDiamondCraft gives sustain:tool ONE non-diamond-craft chance (chest borrow/equip) before escalating diamond_craft_requires_approval.
  const obsCalls = [];
  const obsSupervisor = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        obsCalls.push({ playbook: opts.playbook, params: structuredClone(opts.params) });
        if (opts.playbook === 'sustain') {
          return {
            state: 'ok',
            effects: 'none',
            api_calls: 1,
            stdout: '',
            stderr: '',
            returned: { status: 'escalate', reason: 'diamond_craft_requires_authorization' },
            truncated: {},
          };
        }
        return {
          state: 'ok',
          effects: 'none',
          api_calls: 1,
          stdout: '',
          stderr: '',
          returned: { status: 'escalate', reason: 'needs_tool', minToolTier: 4, remaining: 4 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: { cooked_beef: 2 } }), toolSnapshot: () => ({ food: { safeCount: 2 } }) }),
    getPolicy: () => ({ allowDiamondCraft: false }),
  });
  const obsRes = await obsSupervisor.start({ playbook: 'gather', params: { item: 'obsidian', net_gain: 4 } }, { dispatch: async () => ({}) }).done;
  assert.deepEqual(obsCalls.map((c) => c.playbook), ['gather', 'sustain']);
  assert.equal(obsCalls[1].params.allowChestSearch, true);
  assert.equal(obsCalls[1].params.allowDiamondCraft, undefined);
  assert.equal(obsRes.returned.status, 'escalate');
  assert.equal(obsRes.returned.reason, 'diamond_craft_requires_approval');
  assert.equal(obsRes.returned.decision, 'confirm_diamond_spend');

  // 3. When allowDiamondCraft: true is explicitly authorized, sustain receives tier 4 + allowDiamondCraft: true.
  const authCalls = [];
  const authSupervisor = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        authCalls.push({ playbook: opts.playbook, params: structuredClone(opts.params) });
        if (opts.playbook === 'gather' && authCalls.length === 1) {
          return {
            state: 'ok',
            effects: 'none',
            api_calls: 1,
            stdout: '',
            stderr: '',
            returned: { status: 'escalate', reason: 'needs_tool', needed_tool: 'diamond_pickaxe', minToolTier: 4, remaining: 2 },
            truncated: {},
          };
        }
        return { state: 'ok', effects: 'confirmed', api_calls: 1, stdout: '', stderr: '', returned: { status: 'ok', confirmed: 2, remaining: 0 }, truncated: {} };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({ allowDiamondCraft: true }),
  });
  const authRes = await authSupervisor.start({ playbook: 'gather', params: { item: 'obsidian', net_gain: 2 } }, { dispatch: async () => ({}) }).done;
  assert.equal(authRes.state, 'ok');
  assert.deepEqual(authCalls.map((c) => c.playbook), ['gather', 'sustain', 'gather']);
  assert.equal(authCalls[1].params.toolItem, 'diamond_pickaxe');
  assert.equal(authCalls[1].params.minToolTier, 4);
  assert.equal(authCalls[1].params.allowChestSearch, true);
  assert.equal(authCalls[1].params.allowDiamondCraft, true);
});

test('W3-4 MissionSupervisor runs pre-flight food on produce/place/travel/tend and room on tend/produce/transfer(fetch)', async () => {
  for (const [playbook, params] of [
    ['produce', { item: 'iron_ingot', count: 2 }],
    ['place', { block: 'cobblestone', cells: [{ x: 1, y: 64, z: 1 }] }],
    ['travel', { to: { x: 20, y: 64, z: 0 } }],
    ['tend', { target: 'wheat' }],
  ]) {
    const seq = [];
    let food = 8;
    const inv = { bread: 4 };
    let pos = { x: 0, y: 64, z: 0 };
    const sup = new MissionSupervisor({
      getRunner: () => ({
        async run(opts) {
          seq.push(opts.playbook);
          if (opts.playbook === 'sustain') food = 20;
          if (opts.playbook === 'produce') inv.iron_ingot = 2;
          if (opts.playbook === 'travel') pos = { x: 20, y: 64, z: 0 };
          const extraRet =
            opts.playbook === 'produce' ? { confirmed: { iron_ingot: 2 }, remaining: 0 } :
            opts.playbook === 'place' ? { confirmed: 1, remaining: 0 } :
            opts.playbook === 'travel' ? { reached: true, arrived: true, remaining: 0, confirmed: 1, pos: { ...pos } } :
            opts.playbook === 'tend' ? { confirmed: 1, remaining: 0 } : {};
          return {
            state: 'ok',
            effects: 'confirmed',
            api_calls: 1,
            stdout: '',
            stderr: '',
            returned: { status: 'ok', ...extraRet },
            truncated: {},
          };
        },
      }),
      getBody: () => ({
        snapshot: () => ({ health: 20, food, emptySlots: 8, inventory: { ...inv }, pos: { ...pos } }),
        toolSnapshot: () => ({ food: { safeCount: 4 } }),
      }),
      getPolicy: () => ({ allowAutoDrop: true }),
    });
    const r = await sup.start({ playbook, params }, { dispatch: async () => ({}) }).done;
    assert.equal(r.state, 'ok', playbook);
    assert.deepEqual(seq, ['sustain', playbook], `expected pre-flight sustain:food before ${playbook}`);
  }

  for (const [playbook, params, expectRoom] of [
    ['tend', { target: 'wheat' }, true],
    ['produce', { item: 'torch', count: 4 }, true],
    ['transfer', { mode: 'fetch', items: [{ item: 'iron_ingot', count: 4 }] }, true],
    ['transfer', { mode: 'stash', items: [{ item: 'cobblestone', count: 4 }] }, false],
    ['survey', { targets: ['#ores'] }, false],
  ]) {
    const seq = [];
    let emptySlots = 0;
    const inv = { cobblestone: 4 };
    const sup = new MissionSupervisor({
      getRunner: () => ({
        async run(opts) {
          seq.push(`${opts.playbook}:${opts.params?.mode ?? ''}`);
          if (opts.playbook === 'transfer' && opts.params?.mode === 'make_room') emptySlots = 4;
          if (opts.playbook === 'produce') inv.torch = 4;
          if (opts.playbook === 'transfer' && opts.params?.mode === 'fetch') inv.iron_ingot = 4;
          if (opts.playbook === 'transfer' && opts.params?.mode === 'stash') inv.cobblestone = 0;
          const extraRet =
            opts.playbook === 'produce' ? { confirmed: { torch: 4 }, remaining: 0 } :
            opts.playbook === 'transfer' && opts.params?.mode === 'fetch' ? { confirmed: { iron_ingot: 4 }, remaining: 0 } :
            opts.playbook === 'transfer' && opts.params?.mode === 'stash' ? { confirmed: { cobblestone: 4 }, remaining: 0 } :
            opts.playbook === 'transfer' ? { confirmed: 4, remaining: 0, checkpoint: { freeSlots: 4 } } :
            opts.playbook === 'tend' ? { confirmed: 1, remaining: 0 } :
            opts.playbook === 'survey' ? { candidates: [], count: 0, remaining: 0 } : {};
          return { state: 'ok', effects: 'confirmed', api_calls: 1, stdout: '', stderr: '', returned: { status: 'ok', ...extraRet }, truncated: {} };
        },
      }),
      getBody: () => ({
        snapshot: () => ({ health: 20, food: 20, emptySlots, yaw: 0, inventory: { ...inv }, pos: { x: 0, y: 64, z: 0 } }),
        toolSnapshot: () => ({}),
      }),
      getPolicy: () => ({ allowAutoDrop: true }),
    });
    const r = await sup.start({ playbook, params }, { dispatch: async () => ({}) }).done;
    assert.equal(r.state, 'ok');
    if (expectRoom) {
      assert.deepEqual(seq, ['transfer:make_room', `${playbook}:${params.mode ?? ''}`]);
    } else {
      assert.deepEqual(seq, [`${playbook}:${params.mode ?? ''}`]);
    }
  }
});

test('W3-4 MissionSupervisor resumes dry paused_by_reflex within the segment budget and still fences unknown', async () => {
  // 1. Dry paused_by_reflex (with partial effects) resumes preserving checkpoint and finishes cleanly.
  const resumeSeen = [];
  let attempt = 0;
  const resumeSup = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        attempt++;
        resumeSeen.push({
          netGain: opts.params.net_gain,
          bookState: opts.runtimeCtx?.checkpoint?.bookState,
        });
        if (attempt <= 2) {
          return {
            state: 'ok',
            effects: 'partial',
            api_calls: 2,
            stdout: '',
            stderr: '',
            returned: {
              status: 'partial',
              reason: 'paused_by_reflex',
              confirmed: { coal: 2 },
              remaining: 6 - attempt * 2,
              checkpoint: { bookState: { failedClusters: [`c${attempt}`], blocksBrokenUsed: attempt * 2 } },
            },
            truncated: {},
          };
        }
        return {
          state: 'ok',
          effects: 'confirmed',
          api_calls: 2,
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: { coal: 2 }, remaining: 0 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({}),
  });
  const okRes = await resumeSup.start({ playbook: 'gather', params: { item: 'coal', net_gain: 6 } }, { dispatch: async () => ({}) }).done;
  assert.equal(okRes.state, 'ok');
  assert.equal(attempt, 3);
  assert.equal(resumeSeen[1].netGain, 4);
  assert.deepEqual(resumeSeen[1].bookState, { failedClusters: ['c1'], blocksBrokenUsed: 2 });
  assert.equal(resumeSeen[2].netGain, 2);
  assert.deepEqual(resumeSeen[2].bookState, { failedClusters: ['c1', 'c2'], blocksBrokenUsed: 4 });
  assert.deepEqual(okRes.returned.confirmed, { coal: 6 });

  // 2. Dry pauses use the existing segment budget, not a separate three-pause ceiling.
  let loopCount = 0;
  const boundedSup = new MissionSupervisor({
    maxSegments: 6,
    getRunner: () => ({
      async run() {
        loopCount++;
        return {
          state: 'ok',
          effects: 'confirmed',
          api_calls: 1,
          stdout: '',
          stderr: '',
          returned: { status: 'blocked', reason: 'paused_by_reflex', remaining: 5 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({}),
  });
  const capRes = await boundedSup.start({ playbook: 'gather', params: { item: 'coal', net_gain: 5 } }, { dispatch: async () => ({}) }).done;
  assert.equal(loopCount, 6);
  assert.equal(capRes.returned.status, 'escalate');
  assert.equal(capRes.returned.reason, 'max_segments_reached');

  // 3. effects === 'unknown' on paused_by_reflex ALWAYS escalates immediately on attempt 1!
  let unkCount = 0;
  const unkSup = new MissionSupervisor({
    getRunner: () => ({
      async run() {
        unkCount++;
        return {
          state: 'ok',
          effects: 'unknown',
          api_calls: 1,
          stdout: '',
          stderr: '',
          returned: { status: 'blocked', reason: 'paused_by_reflex', remaining: 5 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({}),
  });
  const unkRes = await unkSup.start({ playbook: 'gather', params: { item: 'coal', net_gain: 5 } }, { dispatch: async () => ({}) }).done;
  assert.equal(unkCount, 1);
  assert.equal(unkRes.effects, 'unknown');
  assert.equal(unkRes.returned.status, 'escalate');
});

test('drop recovery summaries carry navigation hints, but generic counts without recovery evidence do not verify',async()=>{
  const baseAnchor={ x:8,y:64,z:1,dimension:'overworld',radius:24 };
  const lastDeathHint={ pos:{ x:3,y:66,z:7 },dimension:'overworld',at:200,source:'observed_pose',hintOnly:true };
  const body={ snapshot:()=>({ pos:lastDeathHint.pos,dimension:'overworld',lastDeathHint }) };
  const invocation=normalizeRunScriptInvocation({ playbook:'gather',params:{ item:'iron_ore',recoverDrops:true } });
  const sup=new MissionSupervisor({ getBody:()=>body,getPolicy:()=>({baseAnchor}),
    getRunner:()=>({ async run({runtimeCtx}) {
      assert.deepEqual(runtimeCtx.policy.baseAnchor,baseAnchor);
      assert.deepEqual(runtimeCtx.snapshot.baseAnchor,baseAnchor);
      assert.deepEqual(runtimeCtx.snapshot.lastDeathHint,lastDeathHint);
      return { state:'ok',effects:'confirmed',returned:{ status:'ok',confirmed:1,confirmedByItem:{ iron_ore:1 },remaining:0 } };
    } }) });
  const result=await sup.start(invocation,{
    objectiveState:{spentEdits:{ broken:0,placed:0 }},
    onVerified:()=>assert.fail('generic stock counts cannot verify recovery'),
  }).done;
  assert.equal(result.returned.reason,'incomplete_objective');
  assert.deepEqual(result.returned.confirmed,{});
});

test('travel resumes from the live pose without reissuing confirmed edit allowance',async()=>{
  for (const pending of [false,true]) {
    const start={ x:0,y:64,z:0 }, interrupted={ x:1,y:64,z:0 }, target={ x:3,y:64,z:0 };
    let pos=start, verified=false;
    const segments=[];
    const sup=new MissionSupervisor({
      getBody:()=>({ snapshot:()=>({ pos,health:20,food:20 }) }),
      getPolicy:()=>({ home:target,defensiveEditAllowance:2 }),
      getRunner:()=>({ async run({params,dispatch,runtimeCtx}){
        segments.push({pos:runtimeCtx.snapshot.pos,maxBreak:params.maxBreak});
        assert.deepEqual(runtimeCtx.policy.home,target);
        assert.equal(runtimeCtx.snapshot.defensiveEditAllowance,2);
        const move=await dispatch('mc.move',{to:params.to});
        const returned=move.reached
          ? {status:'ok',confirmed:1,remaining:0}
          : {status:'blocked',reason:'paused_by_reflex',remaining:2};
        return {state:'ok',effects:'confirmed',returned};
      } }),
    });
    const result=await sup.start({ playbook:'travel',params:{to:target,route:'wilderness',maxBreak:2} },{
      dispatch:()=>{
        if (segments.length>1) { pos=target; return {reached:true,effects:'confirmed'}; }
        pos=interrupted;
        return {pos,dispatch:'sent',reason:'paused_by_reflex',hasPendingMutation:pending,edits:{broken:1}};
      },
      onVerified:()=>{ verified=true; },
    }).done;
    assert.deepEqual(segments,pending ? [{pos:start,maxBreak:2}] : [{pos:start,maxBreak:2},{pos:interrupted,maxBreak:1}]);
    assert.equal(result.effects,pending ? 'unknown' : 'confirmed');
    assert.equal(verified,!pending);
  }
});

test('W3-4 MissionSupervisor preserves playbook-specific escalation.decision and expands suggestEscalationDecision', async () => {
  // Expanded suggestEscalationDecision reasons
  assert.equal(suggestEscalationDecision('bed_unsafe_dimension'), 'do_not_sleep_in_nether_or_end');
  assert.equal(suggestEscalationDecision('no_fuel'), 'supply_fuel_for_furnace');
  assert.equal(suggestEscalationDecision('no_safe_disposal'), 'move_to_open_space_or_chest');
  assert.equal(suggestEscalationDecision('owner_halt_unacknowledged'), 'acknowledge_owner_halt');
  assert.equal(suggestEscalationDecision('paused_by_reflex'), 'clear_threat_before_resuming');

  // Preserves explicit playbook decision (array and string) while respecting <400B receipt cap.
  const arrayReceipt = buildCompactEscalationReceipt({
    playbook: 'produce',
    reason: 'no_fuel',
    decision: ['add_coal_to_furnace', 'mine_nearby_coal'],
  });
  assert.deepEqual(arrayReceipt.decision, ['add_coal_to_furnace', 'mine_nearby_coal']);
  assert.ok(Buffer.byteLength(JSON.stringify(arrayReceipt), 'utf8') < 400);

  const sup = new MissionSupervisor({
    getRunner: () => ({
      async run() {
        return {
          state: 'ok',
          effects: 'none',
          api_calls: 1,
          stdout: '',
          stderr: '',
          returned: {
            status: 'escalate',
            reason: 'bed_unsafe_dimension',
            decision: ['return_to_overworld_to_sleep'],
          },
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({}),
  });
  const res = await sup.start({ playbook: 'sustain', params: { needs: ['rest'] } }, { dispatch: async () => ({}) }).done;
  assert.equal(res.returned.status, 'escalate');
  assert.equal(res.returned.reason, 'bed_unsafe_dimension');
  assert.deepEqual(res.returned.decision, ['return_to_overworld_to_sleep']);
});

test('P1-3, P1-4, F4: canonical camelCase flags (allowMakeRoom, allowToolCraft), diamond borrow-before-escalate & craftBudget non-escalation, and maxBreakBudget checkpoint resume', async () => {
  // 1. P1-3: contract-validated camelCase allowMakeRoom: false forbids transfer:make_room recovery.
  const noRoomInv = normalizeRunScriptInvocation({
    playbook: 'gather',
    params: { item: 'coal', net_gain: 4, allowMakeRoom: false },
  });
  const noRoomCalls = [];
  const noRoomSup = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        noRoomCalls.push(opts.playbook);
        return {
          state: 'ok',
          effects: 'none',
          api_calls: 1,
          stdout: '',
          stderr: '',
          returned: { status: 'escalate', reason: 'inventory_full', remaining: 4 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 1, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({ allowAutoDrop: true }),
  });
  const noRoomRes = await noRoomSup.start(noRoomInv, { dispatch: async () => ({}) }).done;
  assert.deepEqual(noRoomCalls, ['gather']);
  assert.equal(noRoomRes.returned.status, 'escalate');
  assert.equal(noRoomRes.returned.reason, 'inventory_full');

  // 2. P1-3: contract-validated camelCase allowToolCraft: false dispatches sustain:tool with maxCrafts: 0 & allowChestSearch: true to borrow without crafting.
  const noCraftInv = normalizeRunScriptInvocation({
    playbook: 'gather',
    params: { item: 'iron_ore', net_gain: 3, allowToolCraft: false },
  });
  const borrowCalls = [];
  const borrowSup = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        borrowCalls.push({ playbook: opts.playbook, params: structuredClone(opts.params) });
        if (opts.playbook === 'gather' && borrowCalls.length === 1) {
          return {
            state: 'ok',
            effects: 'none',
            api_calls: 1,
            stdout: '',
            stderr: '',
            returned: { status: 'escalate', reason: 'needs_tool', toolItem: 'stone_pickaxe', minToolTier: 2, remaining: 3 },
            truncated: {},
          };
        }
        return {
          state: 'ok',
          effects: 'confirmed',
          api_calls: 1,
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: { raw_iron: 3 }, remaining: 0 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({}),
  });
  const borrowRes = await borrowSup.start(noCraftInv, { dispatch: async () => ({}) }).done;
  assert.equal(borrowRes.state, 'ok');
  assert.deepEqual(borrowCalls.map((c) => c.playbook), ['gather', 'sustain', 'gather']);
  assert.equal(borrowCalls[1].params.maxCrafts, 0);
  assert.equal(borrowCalls[1].params.allowChestSearch, true);
  assert.equal(borrowCalls[1].params.allowDiamondCraft, undefined);

  // If non-craft borrow fails under allowToolCraft: false, escalate cleanly.
  const borrowFailCalls = [];
  const borrowFailSup = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        borrowFailCalls.push({ playbook: opts.playbook, params: structuredClone(opts.params) });
        if (opts.playbook === 'sustain') {
          return {
            state: 'ok',
            effects: 'none',
            api_calls: 1,
            stdout: '',
            stderr: '',
            returned: { status: 'escalate', reason: 'craft_budget_exhausted' },
            truncated: {},
          };
        }
        return {
          state: 'ok',
          effects: 'none',
          api_calls: 1,
          stdout: '',
          stderr: '',
          returned: { status: 'escalate', reason: 'needs_tool', toolItem: 'stone_pickaxe', minToolTier: 2, remaining: 3 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({}),
  });
  const borrowFailRes = await borrowFailSup.start(noCraftInv, { dispatch: async () => ({}) }).done;
  assert.deepEqual(borrowFailCalls.map((c) => c.playbook), ['gather', 'sustain']);
  assert.equal(borrowFailCalls[1].params.maxCrafts, 0);
  assert.equal(borrowFailRes.returned.status, 'escalate');
  assert.equal(borrowFailRes.returned.reason, 'craft_budget_exhausted');

  // 3. P1-4a: allowDiamondCraft: false + craftBudget: ['diamond', 'stick'] MUST NOT grant diamond craft permission;
  // it strips 'diamond' from forwarded craftBudget, attempts chest borrow once, and escalates diamond_craft_requires_approval on failure.
  const budgetCalls = [];
  const budgetSup = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        budgetCalls.push({ playbook: opts.playbook, params: structuredClone(opts.params) });
        if (opts.playbook === 'sustain') {
          return {
            state: 'ok',
            effects: 'none',
            api_calls: 1,
            stdout: '',
            stderr: '',
            returned: { status: 'escalate', reason: 'diamond_craft_requires_approval' },
            truncated: {},
          };
        }
        return {
          state: 'ok',
          effects: 'none',
          api_calls: 1,
          stdout: '',
          stderr: '',
          returned: { status: 'escalate', reason: 'needs_tool', toolItem: 'diamond_pickaxe', minToolTier: 4, remaining: 2 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({ allowDiamondCraft: false }),
  });
  const budgetRes = await budgetSup.start({
    playbook: 'gather',
    params: { item: 'obsidian', net_gain: 2, allowDiamondCraft: false, craftBudget: ['diamond', 'stick'] },
  }, { dispatch: async () => ({}) }).done;
  assert.deepEqual(budgetCalls.map((c) => c.playbook), ['gather', 'sustain']);
  assert.equal(budgetCalls[1].params.allowChestSearch, true);
  assert.equal(budgetCalls[1].params.allowDiamondCraft, undefined);
  assert.deepEqual(budgetCalls[1].params.craftBudget, ['stick']);
  assert.equal(budgetRes.returned.status, 'escalate');
  assert.equal(budgetRes.returned.reason, 'diamond_craft_requires_approval');
  assert.equal(budgetRes.returned.decision, 'confirm_diamond_spend');

  // 4. P1-4b: Missing diamond pickaxe with allowDiamondCraft: false succeeds when sustain:tool borrows an existing one from chest!
  const diamondBorrowInv = normalizeRunScriptInvocation({
    playbook: 'gather',
    params: { item: 'obsidian', net_gain: 2, allowDiamondCraft: false },
  });
  const diamondBorrowCalls = [];
  const diamondBorrowSup = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        diamondBorrowCalls.push({ playbook: opts.playbook, params: structuredClone(opts.params) });
        if (opts.playbook === 'gather' && diamondBorrowCalls.length === 1) {
          return {
            state: 'ok',
            effects: 'none',
            api_calls: 1,
            stdout: '',
            stderr: '',
            returned: { status: 'escalate', reason: 'needs_tool', toolItem: 'diamond_pickaxe', minToolTier: 4, remaining: 2 },
            truncated: {},
          };
        }
        return {
          state: 'ok',
          effects: 'confirmed',
          api_calls: 1,
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: { obsidian: 2 }, remaining: 0 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({ allowDiamondCraft: false }),
  });
  const diamondBorrowRes = await diamondBorrowSup.start(diamondBorrowInv, { dispatch: async () => ({}) }).done;
  assert.equal(diamondBorrowRes.state, 'ok');
  assert.deepEqual(diamondBorrowCalls.map((c) => c.playbook), ['gather', 'sustain', 'gather']);
  assert.equal(diamondBorrowCalls[1].params.allowChestSearch, true);
  assert.equal(diamondBorrowCalls[1].params.allowDiamondCraft, undefined);

  // 5. F4: Checkpoint resume with maxBreakBudget: 10 + blocksBrokenUsed: 5 passes maxBreakBudget: 10 (5 remaining breaks, not 0).
  const f4Inv = normalizeRunScriptInvocation({
    playbook: 'gather',
    params: { item: 'coal', net_gain: 8, maxBreakBudget: 10 },
  });
  const f4Seen = [];
  let f4Step = 0;
  const f4Sup = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        f4Step++;
        const used = opts.runtimeCtx?.checkpoint?.bookState?.blocksBrokenUsed ?? 0;
        const ceiling = opts.params.maxBreakBudget;
        const remainingBreaks = ceiling - used;
        f4Seen.push({ step: f4Step, ceiling, used, remainingBreaks });
        if (f4Step === 1) {
          return {
            state: 'ok',
            effects: 'confirmed',
            api_calls: 2,
            stdout: '',
            stderr: '',
            returned: {
              status: 'checkpoint',
              reason: 'budget_slice',
              confirmed: { coal: 4 },
              remaining: 4,
              bookState: { blocksBrokenUsed: 5 },
            },
            truncated: {},
          };
        }
        // Simulate gather.js check: if blocksBroken >= maxBreakBudget, it would erroneously escalate break_budget_exhausted!
        assert.ok(used < ceiling, `expected blocksBrokenUsed (${used}) < maxBreakBudget (${ceiling})`);
        assert.equal(remainingBreaks, 5);
        return {
          state: 'ok',
          effects: 'confirmed',
          api_calls: 2,
          stdout: '',
          stderr: '',
          returned: {
            status: 'ok',
            confirmed: { coal: 4 },
            remaining: 0,
            bookState: { blocksBrokenUsed: 10 },
          },
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({}),
  });
  const f4Res = await f4Sup.start(f4Inv, { dispatch: async () => ({}) }).done;
  assert.equal(f4Res.state, 'ok');
  assert.equal(f4Seen.length, 2);
  assert.deepEqual(f4Seen[1], { step: 2, ceiling: 10, used: 5, remainingBreaks: 5 });
  assert.deepEqual(f4Res.returned.confirmed, { coal: 8 });
});

test('W2-C MissionSupervisor triage truth: partial primary/recovery completion with evidence succeeds preserving partial effects while rejecting forged or unknown receipts', async () => {
  // 1. Non-recovery primary segment with effects:'partial' (intermediate move failed) + status:'ok', remaining:0, confirmed:{coal:6} succeeds & preserves effects:'partial'.
  const partialOkSup = new MissionSupervisor({
    getRunner: () => ({
      async run() {
        return Object.defineProperty({
          state: 'ok',
          elapsed_ms: 12,
          api_calls: 6,
          effects: 'partial',
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: { coal: 6 }, remaining: 0 },
          truncated: {},
        }, 'progress', {
          value: {
            confirmed: { coal: 6 },
            remaining: 0,
            first_blocker: { id: 'mc.move', status: 'blocked', reason: 'no_path' },
          },
        });
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({}),
  });
  const partialOkRes = await partialOkSup.start({ playbook: 'gather', params: { item: 'coal', net_gain: 6 } }, { dispatch: async () => ({}) }).done;
  assert.equal(partialOkRes.state, 'ok');
  assert.equal(partialOkRes.effects, 'confirmed');
  assert.equal(partialOkRes.returned.status, 'ok');
  assert.equal(partialOkRes.returned.remaining, 0);
  assert.deepEqual(partialOkRes.returned.confirmed, { coal: 6 });
  assert.equal(partialOkRes.progress?.first_blocker, undefined);

  // 2. Recovery segment (sustain:tool) with effects:'partial' + status:'ok', confirmed:1, remaining:0 resumes primary and keeps historical effects:'partial'.
  const recSeq = [];
  const partialRecSup = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        recSeq.push(opts.playbook);
        if (opts.playbook === 'gather' && recSeq.length === 1) {
          return {
            state: 'ok',
            effects: 'none',
            api_calls: 1,
            stdout: '',
            stderr: '',
            returned: { status: 'escalate', reason: 'needs_tool', toolItem: 'iron_pickaxe', minToolTier: 3, remaining: 4 },
            truncated: {},
          };
        }
        if (opts.playbook === 'sustain') {
          return {
            state: 'ok',
            effects: 'partial',
            api_calls: 3,
            stdout: '',
            stderr: '',
            returned: { status: 'ok', confirmed: 1, remaining: 0 },
            truncated: {},
          };
        }
        return {
          state: 'ok',
          effects: 'confirmed',
          api_calls: 2,
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: { diamond: 4 }, remaining: 0 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({}),
  });
  const partialRecRes = await partialRecSup.start({ playbook: 'gather', params: { item: 'diamond_ore', net_gain: 4 } }, { dispatch: async () => ({}) }).done;
  assert.equal(partialRecRes.state, 'ok');
  assert.equal(partialRecRes.effects, 'confirmed');
  assert.deepEqual(recSeq, ['gather', 'sustain', 'gather']);

  // 3. Forged bare { status: 'ok' } or zero-confirmed or remaining > 0 under effects:'partial' MUST escalate as partial_unresolved.
  for (const badReturned of [
    { status: 'ok' },
    { status: 'ok', remaining: 0, confirmed: 0 },
    { status: 'ok', confirmed: { coal: 2 }, remaining: 4 },
    { status: 'ok', confirmed: { coal: 1 }, remaining: 0 },
  ]) {
    const forgedSup = new MissionSupervisor({
      getRunner: () => ({
        async run() {
          return {
            state: 'ok',
            effects: 'partial',
            api_calls: 2,
            stdout: '',
            stderr: '',
            returned: badReturned,
            truncated: {},
          };
        },
      }),
      getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
      getPolicy: () => ({}),
    });
    const forgedRes = await forgedSup.start({ playbook: 'gather', params: { item: 'coal', net_gain: 6 } }, { dispatch: async () => ({}) }).done;
    assert.equal(forgedRes.returned.status, 'escalate', JSON.stringify(badReturned));
    assert.equal(forgedRes.returned.reason, 'partial_unresolved', JSON.stringify(badReturned));
  }

  // 4. Hard safety invariant: effects:'unknown' or unconfirmed writes ALWAYS escalate even when remaining === 0 and confirmed === net_gain.
  for (const badSeg of [
    { effects: 'unknown', returned: { status: 'ok', confirmed: { coal: 6 }, remaining: 0 } },
    {
      effects: 'partial',
      returned: { status: 'ok', confirmed: { coal: 6 }, remaining: 0, unconfirmed: [{ x: 1, y: 64, z: 0 }] },
    },
  ]) {
    const unkSup = new MissionSupervisor({
      getRunner: () => ({
        async run() {
          return { state: 'ok', api_calls: 2, stdout: '', stderr: '', truncated: {}, ...badSeg };
        },
      }),
      getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
      getPolicy: () => ({}),
    });
    const unkRes = await unkSup.start({ playbook: 'gather', params: { item: 'coal', net_gain: 6 } }, { dispatch: async () => ({}) }).done;
    assert.equal(unkRes.returned.status, 'escalate');
    if (badSeg.effects === 'unknown') assert.equal(unkRes.effects, 'unknown');
    assert.ok(unkRes.returned.reason === 'unknown_effects' || unkRes.progress?.unconfirmed?.length > 0);
  }

  // 5. Place under effects:'partial' with credible completion evidence succeeds preserving partial effects.
  const placePartialSup = new MissionSupervisor({
    getRunner: () => ({
      async run() {
        return {
          state: 'ok',
          effects: 'partial',
          api_calls: 4,
          stdout: '',
          stderr: '',
          returned: { status: 'ok', playbook: 'place', confirmed: 3, remaining: 0 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({}),
  });
  const placePartialRes = await placePartialSup.start({
    playbook: 'place',
    params: { block: 'cobblestone', cells: [{ x: 1, y: 64, z: 1 }] },
  }, { dispatch: async () => ({}) }).done;
  assert.equal(placePartialRes.state, 'ok');
  assert.equal(placePartialRes.effects, 'confirmed');
  assert.equal(placePartialRes.returned.confirmed, 3);
});

test('F3-2 MissionSupervisor separates action ledger (broken/placed/opened) from item-gain accounting and completion verification', async () => {
  // 1. net_gain: 6 with returned.confirmed: { coal: 1 }, remaining: 0, AND progress.confirmed: { broken: 5, obtained: 1 }
  //    must NOT pass completion (1 < 6) and must preserve returned.confirmed: { coal: 1 } without broken: 5.
  const partialShortSup = new MissionSupervisor({
    getRunner: () => ({
      async run() {
        return Object.defineProperty({
          state: 'ok',
          effects: 'partial',
          api_calls: 6,
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: { coal: 1 }, remaining: 0 },
          truncated: {},
        }, 'progress', {
          value: { confirmed: { broken: 5, obtained: 1 }, remaining: 0 },
        });
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({}),
  });
  const shortRes = await partialShortSup.start(
    { playbook: 'gather', params: { item: 'coal', net_gain: 6 } },
    { dispatch: async () => ({}) }
  ).done;
  assert.equal(shortRes.returned.status, 'escalate');
  assert.equal(shortRes.returned.reason, 'partial_unresolved');
  assert.deepEqual(shortRes.returned.confirmed, { coal: 1 });
  assert.deepEqual(shortRes.progress?.confirmed, { coal: 1 });

  // 2. Partial completion with retObj.confirmed: { coal: 6 } + progress.confirmed: { broken: 12, obtained: 6 }
  //    succeeds cleanly and preserves returned.confirmed: { coal: 6 } (not polluted by broken/obtained).
  const partialFullSup = new MissionSupervisor({
    getRunner: () => ({
      async run() {
        return Object.defineProperty({
          state: 'ok',
          effects: 'partial',
          api_calls: 8,
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: { coal: 6 }, remaining: 0 },
          truncated: {},
        }, 'progress', {
          value: {
            confirmed: { broken: 12, obtained: 6 },
            remaining: 0,
            first_blocker: { id: 'mc.move', status: 'blocked', reason: 'no_path' },
          },
        });
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({}),
  });
  const fullRes = await partialFullSup.start(
    { playbook: 'gather', params: { item: 'coal', net_gain: 6 } },
    { dispatch: async () => ({}) }
  ).done;
  assert.equal(fullRes.state, 'ok');
  assert.equal(fullRes.effects, 'confirmed');
  assert.equal(fullRes.returned.status, 'ok');
  assert.deepEqual(fullRes.returned.confirmed, { coal: 6 });
  assert.deepEqual(fullRes.progress?.confirmed, { coal: 6 });

  // 3. Fallback when returned lacks confirmed and numeric obtained: broken/placed/opened are stripped for gather/produce/transfer.
  for (const [playbook, params, progressConfirmed, expectedConfirmed] of [
    ['gather', { item: 'coal', net_gain: 6 }, { broken: 6 }, {}],
    ['gather', { item: 'coal', net_gain: 6 }, { broken: 5, obtained: 2 }, { obtained: 2 }],
    ['produce', { item: 'torch', count: 4 }, { opened: 2, placed: 1, crafted: 4 }, { crafted: 4 }],
    ['transfer', { mode: 'stash', items: [{ item: 'coal', count: 4 }] }, { opened: 3, broken: 1 }, {}],
  ]) {
    const fallbackSup = new MissionSupervisor({
      getRunner: () => ({
        async run() {
          return Object.defineProperty({
            state: 'ok',
            effects: 'partial',
            api_calls: 3,
            stdout: '',
            stderr: '',
            returned: { status: 'ok', remaining: 0 },
            truncated: {},
          }, 'progress', {
            value: { confirmed: progressConfirmed, remaining: 0 },
          });
        },
      }),
      getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
      getPolicy: () => ({}),
    });
    const r = await fallbackSup.start({ playbook, params }, { dispatch: async () => ({}) }).done;
    assert.deepEqual(r.returned.confirmed, expectedConfirmed, `${playbook}:${JSON.stringify(progressConfirmed)}`);
    if (Object.keys(expectedConfirmed).length === 0 || (params.net_gain && (expectedConfirmed.obtained ?? 0) < params.net_gain)) {
      assert.equal(r.returned.status, 'escalate');
      assert.equal(r.returned.reason, 'partial_unresolved');
    } else {
      assert.equal(r.returned.status, 'ok');
    }
  }
});

test('R3F-C MissionSupervisor enforces objective-specific units and completion evidence on both FX.CONFIRMED and FX.PARTIAL', async () => {
  const runCase = async ({ playbook, params, segRes }) => {
    const sup = new MissionSupervisor({
      getRunner: () => ({
        async run() {
          return segRes;
        },
      }),
      getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
      getPolicy: () => ({}),
    });
    return sup.start({ playbook, params }, { dispatch: async () => ({}) }).done;
  };

  // 1. FX.CONFIRMED and FX.PARTIAL reject action-ledger-only / wrong-item / shortfall item objectives.
  for (const effects of ['confirmed', 'partial']) {
    const brokenOnly = await runCase({
      playbook: 'gather',
      params: { item: 'coal', net_gain: 6 },
      segRes: {
        state: 'ok',
        effects,
        api_calls: 4,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', confirmed: { broken: 6 }, remaining: 0 },
        truncated: {},
      },
    });
    assert.equal(brokenOnly.returned.status, 'escalate', `broken-only under ${effects}`);
    assert.deepEqual(brokenOnly.returned.confirmed, {});

    const brokenProgressOnly = await runCase({
      playbook: 'gather',
      params: { item: 'coal', net_gain: 6 },
      segRes: Object.defineProperty({
        state: 'ok',
        effects,
        api_calls: 4,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', remaining: 0 },
        truncated: {},
      }, 'progress', {
        value: { confirmed: { broken: 6 }, remaining: 0 },
      }),
    });
    assert.equal(brokenProgressOnly.returned.status, 'escalate', `broken progress-only under ${effects}`);
    assert.deepEqual(brokenProgressOnly.returned.confirmed, {});

    const mixedShortfall = await runCase({
      playbook: 'gather',
      params: { item: 'coal', net_gain: 6 },
      segRes: {
        state: 'ok',
        effects,
        api_calls: 6,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', confirmed: { coal: 1, cobblestone: 5 }, remaining: 0 },
        truncated: {},
      },
    });
    assert.equal(mixedShortfall.returned.status, 'escalate', `mixed coal+cobblestone shortfall under ${effects}`);
    assert.deepEqual(mixedShortfall.returned.confirmed, { coal: 1 });
    assert.deepEqual(mixedShortfall.progress?.confirmed, { coal: 1 });

    const wrongItemProduce = await runCase({
      playbook: 'produce',
      params: { item: 'iron_ingot', count: 4 },
      segRes: {
        state: 'ok',
        effects,
        api_calls: 3,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', confirmed: { raw_iron: 4 }, remaining: 0 },
        truncated: {},
      },
    });
    assert.equal(wrongItemProduce.returned.status, 'escalate', `wrong produce item under ${effects}`);
    assert.deepEqual(wrongItemProduce.returned.confirmed, {});

    const wrongItemTransfer = await runCase({
      playbook: 'transfer',
      params: { mode: 'fetch', items: [{ item: 'iron_ingot', count: 4 }] },
      segRes: {
        state: 'ok',
        effects,
        api_calls: 3,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', confirmed: { coal: 4 }, remaining: 0 },
        truncated: {},
      },
    });
    assert.equal(wrongItemTransfer.returned.status, 'escalate', `wrong transfer item under ${effects}`);
    assert.deepEqual(wrongItemTransfer.returned.confirmed, {});
  }

  // 2. Valid objective-matching items succeed on both FX.CONFIRMED and FX.PARTIAL, stripping unrelated keys.
  for (const effects of ['confirmed', 'partial']) {
    const cleanMixed = await runCase({
      playbook: 'gather',
      params: { item: 'coal', net_gain: 6 },
      segRes: {
        state: 'ok',
        effects,
        api_calls: 6,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', confirmed: { coal: 6, cobblestone: 5 }, remaining: 0 },
        truncated: {},
      },
    });
    assert.equal(cleanMixed.state, 'ok');
    assert.equal(cleanMixed.effects, 'confirmed');
    assert.equal(cleanMixed.returned.status, 'ok');
    assert.deepEqual(cleanMixed.returned.confirmed, { coal: 6 });

    const oreDropMatch = await runCase({
      playbook: 'gather',
      params: { item: 'iron_ore', net_gain: 4 },
      segRes: {
        state: 'ok',
        effects,
        api_calls: 4,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', confirmed: { raw_iron: 4 }, remaining: 0 },
        truncated: {},
      },
    });
    assert.equal(oreDropMatch.state, 'ok');
    assert.equal(oreDropMatch.returned.status, 'ok');
    assert.deepEqual(oreDropMatch.returned.confirmed, { raw_iron: 4 });
  }

  // 3. Edge cases: produce charcoal rejects coal; gather target already satisfied, tend capped finite remaining, and transfer make_room pass cleanly.
  const wrongCharcoal = await runCase({
    playbook: 'produce',
    params: { item: 'charcoal', count: 4 },
    segRes: {
      state: 'ok',
      effects: 'confirmed',
      api_calls: 2,
      stdout: '',
      stderr: '',
      returned: { status: 'ok', confirmed: { coal: 4 }, remaining: 0 },
      truncated: {},
    },
  });
  assert.equal(wrongCharcoal.returned.status, 'escalate');
  assert.deepEqual(wrongCharcoal.returned.confirmed, {});

  const gatherTargetMet = await runCase({
    playbook: 'gather',
    params: { item: 'coal', target: 8 },
    segRes: {
      state: 'ok',
      effects: 'confirmed',
      api_calls: 1,
      stdout: '',
      stderr: '',
      returned: { status: 'ok', confirmed: 0, remaining: 0, checkpoint: { initialCount: 8, target: 8 } },
      truncated: {},
    },
  });
  assert.equal(gatherTargetMet.state, 'ok');
  assert.equal(gatherTargetMet.returned.status, 'ok');

  const tendCapped = await runCase({
    playbook: 'tend',
    params: { target: 'wheat', limit: 4 },
    segRes: {
      state: 'ok',
      effects: 'confirmed',
      api_calls: 5,
      stdout: '',
      stderr: '',
      returned: { status: 'ok', confirmed: 4, harvested: 4, replanted: 4, remaining: 2 },
      truncated: {},
    },
  });
  assert.equal(tendCapped.state, 'ok');
  assert.equal(tendCapped.returned.status, 'ok');

  const makeRoomMet = await runCase({
    playbook: 'transfer',
    params: { mode: 'make_room', minEmptySlots: 4 },
    segRes: {
      state: 'ok',
      effects: 'confirmed',
      api_calls: 2,
      stdout: '',
      stderr: '',
      returned: { status: 'ok', confirmed: 2, remaining: 0, checkpoint: { freeSlots: 4 } },
      truncated: {},
    },
  });
  assert.equal(makeRoomMet.state, 'ok');
  assert.equal(makeRoomMet.returned.status, 'ok');
});

test('R4F-C MissionSupervisor deduplicates generic/specific confirmed keys, blocks already_satisfied bypass, and never falls back to raw confirmed', async () => {
  const runCase = async ({ playbook, params, segRes, segSeq }) => {
    let idx = 0;
    const sup = new MissionSupervisor({
      getRunner: () => ({
        async run() {
          if (segSeq) return segSeq[Math.min(idx++, segSeq.length - 1)];
          return segRes;
        },
      }),
      getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
      getPolicy: () => ({}),
    });
    return sup.start({ playbook, params }, { dispatch: async () => ({}) }).done;
  };

  // 1. { coal: 3, obtained: 3 } must NOT double-count to 6 on FX.CONFIRMED or FX.PARTIAL, and must strip 'obtained'.
  for (const effects of ['confirmed', 'partial']) {
    for (const countParam of [{ count: 4 }, { net_gain: 6 }]) {
      const shortDup = await runCase({
        playbook: 'gather',
        params: { item: 'coal', ...countParam },
        segRes: {
          state: 'ok',
          effects,
          api_calls: 4,
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: { coal: 3, obtained: 3 }, remaining: 0 },
          truncated: {},
        },
      });
      assert.equal(shortDup.returned.status, 'escalate', `coal+obtained should not pass ${JSON.stringify(countParam)} under ${effects}`);
      assert.deepEqual(shortDup.returned.confirmed, { coal: 3 });
      assert.deepEqual(shortDup.progress?.confirmed, { coal: 3 });
    }

    const exactDup = await runCase({
      playbook: 'gather',
      params: { item: 'coal', count: 3 },
      segRes: {
        state: 'ok',
        effects,
        api_calls: 4,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', confirmed: { coal: 3, obtained: 3 }, remaining: 0 },
        truncated: {},
      },
    });
    assert.equal(exactDup.state, 'ok');
    assert.equal(exactDup.effects, 'confirmed');
    assert.equal(exactDup.returned.status, 'ok');
    assert.deepEqual(exactDup.returned.confirmed, { coal: 3 }, `exact match must strip obtained under ${effects}`);
    assert.deepEqual(exactDup.progress?.confirmed, { coal: 3 });
  }

  // 2. Generic-only keys ({ obtained: 3, crafted: 3 }, { confirmed: 3, crafted: 3 }) must NOT sum to 6 and keep precedence obtained > confirmed > crafted.
  for (const effects of ['confirmed', 'partial']) {
    const genericDupShort = await runCase({
      playbook: 'produce',
      params: { item: 'torch', count: 4 },
      segRes: {
        state: 'ok',
        effects,
        api_calls: 3,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', confirmed: { obtained: 3, crafted: 3 }, remaining: 0 },
        truncated: {},
      },
    });
    assert.equal(genericDupShort.returned.status, 'escalate', `obtained+crafted should not pass count:4 under ${effects}`);
    assert.deepEqual(genericDupShort.returned.confirmed, { obtained: 3 });

    const genericPrecExact = await runCase({
      playbook: 'produce',
      params: { item: 'torch', count: 3 },
      segRes: {
        state: 'ok',
        effects,
        api_calls: 3,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', confirmed: { confirmed: 3, crafted: 3 }, remaining: 0 },
        truncated: {},
      },
    });
    assert.equal(genericPrecExact.returned.status, 'ok');
    assert.deepEqual(genericPrecExact.returned.confirmed, { confirmed: 3 }, `precedence must keep confirmed over crafted under ${effects}`);
  }

  // 3. Cross-segment checkpoint accumulation deduplicates per-segment duplicates without losing multi-segment progress.
  const multiSegDup = await runCase({
    playbook: 'gather',
    params: { item: 'coal', net_gain: 6 },
    segSeq: [
      {
        state: 'ok',
        effects: 'partial',
        api_calls: 2,
        stdout: '',
        stderr: '',
        returned: { status: 'partial', reason: 'paused_by_reflex', confirmed: { coal: 2, obtained: 2 }, remaining: 4 },
        truncated: {},
      },
      {
        state: 'ok',
        effects: 'confirmed',
        api_calls: 2,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', confirmed: { coal: 1, obtained: 1 }, remaining: 0 },
        truncated: {},
      },
    ],
  });
  assert.equal(multiSegDup.returned.status, 'escalate', '2+1=3 must not double-count across retries');
  assert.deepEqual(multiSegDup.returned.confirmed, { coal: 3 });

  const multiSegMixed = await runCase({
    playbook: 'gather',
    params: { item: 'coal', net_gain: 6 },
    segSeq: [
      Object.defineProperty({
        state: 'ok',
        effects: 'partial',
        api_calls: 2,
        stdout: '',
        stderr: '',
        returned: { status: 'partial', reason: 'paused_by_reflex', remaining: 4 },
        truncated: {},
      }, 'progress', { value: { confirmed: { broken: 3, obtained: 2 }, remaining: 4 } }),
      {
        state: 'ok',
        effects: 'confirmed',
        api_calls: 2,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', confirmed: { coal: 4, obtained: 4 }, remaining: 0 },
        truncated: {},
      },
    ],
  });
  assert.equal(multiSegMixed.returned.status, 'ok', 'legitimate 2 (generic seg1) + 4 (specific seg2) = 6 should pass cleanly');
  assert.deepEqual(multiSegMixed.returned.confirmed, { obtained: 2, coal: 4 });
  assert.deepEqual(multiSegMixed.progress?.confirmed, { obtained: 2, coal: 4 });

  // 4. { broken: 6, reason: 'already_satisfied' } must NOT waive positive requiredCount on FX.CONFIRMED or FX.PARTIAL and must NOT fall back to { broken: 6 }.
  for (const effects of ['confirmed', 'partial']) {
    for (const [playbook, params] of [
      ['gather', { item: 'coal', count: 4 }],
      ['gather', { item: 'coal', net_gain: 4 }],
      ['produce', { item: 'torch', count: 4 }],
      ['transfer', { mode: 'fetch', item: 'coal', count: 4 }],
      ['transfer', { mode: 'fetch', items: [{ item: 'coal', count: 4 }] }],
    ]) {
      const spoofed = await runCase({
        playbook,
        params,
        segRes: {
          state: 'ok',
          effects,
          api_calls: 2,
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: { broken: 6 }, reason: 'already_satisfied', remaining: 0 },
          truncated: {},
        },
      });
      assert.equal(spoofed.returned.status, 'escalate', `${playbook} ${JSON.stringify(params)} under ${effects}`);
      assert.deepEqual(spoofed.returned.confirmed, {}, `${playbook} must not leak { broken: 6 }`);
    }
  }

  // 5. Legitimate already_satisfied (no positive item-gain requirement) still succeeds, while item-objective playbooks never fall back to raw { broken: 6 }.
  for (const effects of ['confirmed', 'partial']) {
    const placeSat = await runCase({
      playbook: 'place',
      params: { block: 'cobblestone', mode: 'repair', cells: [{ x: 1, y: 64, z: 1 }] },
      segRes: {
        state: 'ok',
        effects,
        api_calls: 1,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', playbook: 'place', confirmed: 0, reason: 'already_satisfied', remaining: 0 },
        truncated: {},
      },
    });
    assert.equal(placeSat.state, 'ok');
    assert.equal(placeSat.returned.status, 'ok');

    const gatherTargetSat = await runCase({
      playbook: 'gather',
      params: { item: 'coal', target: 8 },
      segRes: {
        state: 'ok',
        effects,
        api_calls: 1,
        stdout: '',
        stderr: '',
        returned: {
          status: 'ok',
          confirmed: { broken: 6 },
          reason: 'already_satisfied',
          remaining: 0,
          checkpoint: { initialCount: 8, target: 8 },
        },
        truncated: {},
      },
    });
    assert.equal(gatherTargetSat.state, 'ok');
    assert.equal(gatherTargetSat.returned.status, 'ok');
    assert.deepEqual(gatherTargetSat.returned.confirmed, {}, `gather target mode must not leak raw { broken: 6 } under ${effects}`);

    const makeRoomSat = await runCase({
      playbook: 'transfer',
      params: { mode: 'make_room', minEmptySlots: 4 },
      segRes: {
        state: 'ok',
        effects,
        api_calls: 1,
        stdout: '',
        stderr: '',
        returned: {
          status: 'ok',
          confirmed: { placed: 2, broken: 4 },
          reason: 'already_satisfied',
          remaining: 0,
          checkpoint: { freeSlots: 4 },
        },
        truncated: {},
      },
    });
    assert.equal(makeRoomSat.state, 'ok');
    assert.equal(makeRoomSat.returned.status, 'ok');
    assert.deepEqual(makeRoomSat.returned.confirmed, {}, `transfer make_room must not leak raw { placed, broken } under ${effects}`);
  }
});

test('R5F-C MissionSupervisor keeps generic progress separate across segments and enforces per-item transfer accounting', async () => {
  const runCase = async ({ playbook, params, segRes, segSeq }) => {
    let idx = 0;
    const sup = new MissionSupervisor({
      getRunner: () => ({
        async run() {
          if (segSeq) return segSeq[Math.min(idx++, segSeq.length - 1)];
          return segRes;
        },
      }),
      getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
      getPolicy: () => ({}),
    });
    return sup.start({ playbook, params }, { dispatch: async () => ({}) }).done;
  };

  // 1. Per-item transfer accounting blocks { coal: 6 } for 2 coal + 4 iron_ingot (both array and object forms, under FX.CONFIRMED and FX.PARTIAL).
  for (const items of [
    [{ item: 'coal', count: 2 }, { item: 'iron_ingot', count: 4 }],
    { coal: 2, iron_ingot: 4 },
  ]) {
    for (const effects of ['confirmed', 'partial']) {
      const wrongBreakdown = await runCase({
        playbook: 'transfer',
        params: { mode: 'fetch', items },
        segRes: {
          state: 'ok',
          effects,
          api_calls: 4,
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: { coal: 6 }, remaining: 0 },
          truncated: {},
        },
      });
      assert.equal(wrongBreakdown.returned.status, 'escalate', `coal:6 must escalate for ${JSON.stringify(items)} under ${effects}`);
      assert.deepEqual(wrongBreakdown.returned.confirmed, { coal: 6 });

      const exactBreakdown = await runCase({
        playbook: 'transfer',
        params: { mode: 'fetch', items },
        segRes: {
          state: 'ok',
          effects,
          api_calls: 4,
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: { coal: 2, iron_ingot: 4 }, remaining: 0 },
          truncated: {},
        },
      });
      assert.equal(exactBreakdown.state, 'ok');
      assert.equal(exactBreakdown.effects, 'confirmed');
      assert.equal(exactBreakdown.returned.status, 'ok', `2 coal + 4 iron_ingot must pass under ${effects}`);
      assert.deepEqual(exactBreakdown.returned.confirmed, { coal: 2, iron_ingot: 4 });
    }
  }

  // 2. Two-segment { obtained: 2 } + { iron_ingot: 4 } must stay { obtained: 2, iron_ingot: 4 } (never { iron_ingot: 6 })
  // and must escalate for both { coal: 2, iron_ingot: 4 } and { iron_ingot: 6 }.
  for (const effects of ['confirmed', 'partial']) {
    for (const items of [
      [{ item: 'coal', count: 2 }, { item: 'iron_ingot', count: 4 }],
      [{ item: 'iron_ingot', count: 6 }],
    ]) {
      const mixedCrossSeg = await runCase({
        playbook: 'transfer',
        params: { mode: 'fetch', items },
        segSeq: [
          {
            state: 'ok',
            effects: 'partial',
            api_calls: 2,
            stdout: '',
            stderr: '',
            returned: { status: 'partial', reason: 'paused_by_reflex', confirmed: { obtained: 2 }, remaining: 4 },
            truncated: {},
          },
          {
            state: 'ok',
            effects,
            api_calls: 2,
            stdout: '',
            stderr: '',
            returned: { status: 'ok', confirmed: { iron_ingot: 4 }, remaining: 0 },
            truncated: {},
          },
        ],
      });
      assert.equal(mixedCrossSeg.returned.status, 'escalate', `obtained:2 + iron_ingot:4 must escalate for ${JSON.stringify(items)} under ${effects}`);
      assert.deepEqual(mixedCrossSeg.returned.confirmed, { obtained: 2, iron_ingot: 4 });
      assert.deepEqual(mixedCrossSeg.progress?.confirmed, { obtained: 2, iron_ingot: 4 });
    }
  }

  // 3. Reverse order { iron_ingot: 4 } + { obtained: 2 } also keeps generic separate, and net_gain fallback sums { obtained, specific }.
  const reverseCrossSeg = await runCase({
    playbook: 'transfer',
    params: { mode: 'fetch', items: [{ item: 'iron_ingot', count: 6 }] },
    segSeq: [
      {
        state: 'ok',
        effects: 'partial',
        api_calls: 2,
        stdout: '',
        stderr: '',
        returned: { status: 'partial', reason: 'paused_by_reflex', confirmed: { iron_ingot: 4 }, remaining: 2 },
        truncated: {},
      },
      {
        state: 'ok',
        effects: 'confirmed',
        api_calls: 2,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', confirmed: { obtained: 2 }, remaining: 0 },
        truncated: {},
      },
    ],
  });
  assert.equal(reverseCrossSeg.returned.status, 'escalate');
  assert.deepEqual(reverseCrossSeg.returned.confirmed, { iron_ingot: 4, obtained: 2 });

  const netGainFallback = await runCase({
    playbook: 'gather',
    params: { item: 'coal', net_gain: 6 },
    segSeq: [
      {
        state: 'ok',
        effects: 'partial',
        api_calls: 2,
        stdout: '',
        stderr: '',
        returned: { status: 'partial', reason: 'paused_by_reflex', confirmed: { obtained: 2 } },
        truncated: {},
      },
      {
        state: 'ok',
        effects: 'confirmed',
        api_calls: 2,
        stdout: '',
        stderr: '',
        returned: { status: 'escalate', reason: 'target_exhausted', confirmed: { coal: 2 } },
        truncated: {},
      },
    ],
  });
  assert.equal(netGainFallback.returned.status, 'escalate');
  assert.deepEqual(netGainFallback.returned.confirmed, { obtained: 2, coal: 2 });
  assert.equal(netGainFallback.returned.remaining, 2);
});

test('R6F-B MissionSupervisor consumes transfer confirmedByItem end-to-end while blocking scalar-only, incomplete, and spoofed receipts', async () => {
  const makeChestHarness = ({ initialContainer, initialPlayer }) => {
    const containerSlots = initialContainer.map((s) => ({ ...s }));
    const playerSlots = initialPlayer.map((s) => ({ ...s }));
    const invStart = 27;
    const toInventory = () => {
      const inv = {};
      for (const s of playerSlots) {
        if (s.count > 0) inv[s.name] = (inv[s.name] ?? 0) + s.count;
      }
      return inv;
    };
    const snapshot = () => {
      const used = playerSlots.filter((s) => s.count > 0).length;
      return { pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: toInventory(), emptySlots: Math.max(0, 36 - used) };
    };
    const slotBucket = (slotIdx) => (slotIdx < invStart ? { arr: containerSlots, key: slotIdx } : { arr: playerSlots, key: slotIdx - 18 });
    const mc = {
      observe: async ({ what }) => {
        if (what === 'state') return snapshot();
        if (what === 'containers') return { containers: [] };
        return {
          id: 201,
          type: 'generic_9x3',
          isPlayerInventory: false,
          inventoryStart: invStart,
          windowGeneration: 1,
          containerSlots: containerSlots.filter((s) => s.count > 0).map((s) => ({ ...s })),
          playerSlots: playerSlots.filter((s) => s.count > 0).map((s) => ({ ...s })),
        };
      },
      find: async () => [{ block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
      use: async () => ({ status: 'ok', window: { id: 201, generation: 1 }, effects: 'confirmed' }),
      window: async (args) => {
        if (args.action === 'close') return { status: 'ok', effects: 'confirmed' };
        const { arr: srcArr, key: srcKey } = slotBucket(args.from);
        const { arr: dstArr, key: dstKey } = slotBucket(args.to);
        const src = srcArr.find((s) => s.slot === srcKey);
        if (!src || src.count < args.count) return { status: 'failed', reason: 'source_empty', effects: 'confirmed' };
        const beforeSrc = { ...src };
        src.count -= args.count;
        const afterSrc = src.count > 0 ? { ...src } : null;
        let dst = dstArr.find((s) => s.slot === dstKey);
        const beforeDst = dst ? { ...dst } : null;
        if (dst) {
          dst.count += args.count;
        } else {
          dst = { slot: dstKey, name: src.name, count: args.count, maxStackSize: src.maxStackSize ?? 64 };
          dstArr.push(dst);
        }
        return {
          status: 'ok',
          count: args.count,
          changedSlots: [
            { slot: args.from, before: beforeSrc, after: afterSrc },
            { slot: args.to, before: beforeDst, after: { ...dst } },
          ],
          effects: 'confirmed',
        };
      },
    };
    return { mc, snapshot };
  };

  // 1. End-to-end MissionSupervisor executing real PLAYBOOK_MODULES.transfer.run against an in-memory chest (fetch & stash).
  for (const [mode, initialContainer, initialPlayer] of [
    [
      'fetch',
      [{ slot: 0, name: 'coal', count: 10, maxStackSize: 64 }, { slot: 1, name: 'iron_ingot', count: 8, maxStackSize: 64 }],
      [],
    ],
    [
      'stash',
      [],
      [{ slot: 9, name: 'coal', count: 5, maxStackSize: 64 }, { slot: 10, name: 'iron_ingot', count: 6, maxStackSize: 64 }],
    ],
  ]) {
    const harness = makeChestHarness({ initialContainer, initialPlayer });
    const sup = new MissionSupervisor({
      getRunner: () => ({
        async run(opts) {
          const returned = await PLAYBOOK_MODULES.transfer.run(opts.params, {
            mc: harness.mc,
            helpers: createHelpers(harness.mc),
            budget: { nearLimit: () => false },
          });
          return { state: 'ok', effects: 'confirmed', api_calls: 6, stdout: '', stderr: '', returned, truncated: {} };
        },
      }),
      getBody: () => ({ snapshot: () => harness.snapshot(), toolSnapshot: () => ({}) }),
      getPolicy: () => ({}),
    });
    const res = await sup.start(
      { playbook: 'transfer', params: { mode, items: [{ item: 'coal', count: 2 }, { item: 'iron_ingot', count: 4 }] } },
      { dispatch: async () => ({}) }
    ).done;
    assert.equal(res.state, 'ok', `${mode} real transfer.run must succeed`);
    assert.equal(res.returned.status, 'ok');
    assert.equal(res.returned.confirmed, 6);
    assert.deepEqual(res.returned.confirmedByItem, { coal: 2, iron_ingot: 4 });
  }

  const runMockCase = async ({ params, segRes, segSeq, emptySlots = 10, policy = {} }) => {
    let idx = 0;
    let curEmptySlots = emptySlots;
    const sup = new MissionSupervisor({
      getRunner: () => ({
        async run(opts) {
          if (opts.playbook === 'transfer' && opts.params?.mode === 'make_room') {
            curEmptySlots = 6;
            return { state: 'ok', effects: 'confirmed', api_calls: 2, stdout: '', stderr: '', returned: { status: 'ok', confirmed: 2, remaining: 0, checkpoint: { freeSlots: 6 } }, truncated: {} };
          }
          if (segSeq) return segSeq[Math.min(idx++, segSeq.length - 1)];
          return segRes;
        },
      }),
      getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: curEmptySlots, inventory: {} }), toolSnapshot: () => ({}) }),
      getPolicy: () => policy,
    });
    return sup.start({ playbook: 'transfer', params }, { dispatch: async () => ({}) }).done;
  };

  const twoItemParams = { mode: 'fetch', items: [{ item: 'coal', count: 2 }, { item: 'iron_ingot', count: 4 }] };

  // 2. Wrong breakdown ({ coal: 6 }), scalar-only ({ confirmed: 6 }), empty breakdown ({}), and spoofed ledger ({ broken: 6 }) still escalate.
  for (const effects of ['confirmed', 'partial']) {
    const wrongByItem = await runMockCase({
      params: twoItemParams,
      segRes: {
        state: 'ok',
        effects,
        api_calls: 4,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', playbook: 'transfer', confirmed: 6, confirmedByItem: { coal: 6 }, remaining: 0 },
        truncated: {},
      },
    });
    assert.equal(wrongByItem.returned.status, 'escalate', `coal:6 confirmedByItem must escalate under ${effects}`);
    assert.equal(wrongByItem.returned.reason, effects === 'confirmed' ? 'incomplete_objective' : 'partial_unresolved');
    assert.deepEqual(wrongByItem.returned.confirmed, { coal: 6 });

    const scalarOnly = await runMockCase({
      params: twoItemParams,
      segRes: {
        state: 'ok',
        effects,
        api_calls: 4,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', playbook: 'transfer', confirmed: 6, remaining: 0 },
        truncated: {},
      },
    });
    assert.equal(scalarOnly.returned.status, 'escalate', `scalar-only confirmed:6 must escalate under ${effects}`);
    assert.equal(scalarOnly.returned.reason, effects === 'confirmed' ? 'incomplete_objective' : 'partial_unresolved');

    const spoofedBroken = await runMockCase({
      params: twoItemParams,
      segRes: {
        state: 'ok',
        effects,
        api_calls: 4,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', playbook: 'transfer', confirmed: 6, confirmedByItem: { broken: 6 }, remaining: 0 },
        truncated: {},
      },
    });
    assert.equal(spoofedBroken.returned.status, 'escalate', `spoofed broken confirmedByItem must escalate under ${effects}`);
    assert.deepEqual(spoofedBroken.returned.confirmed, {});

    const emptyByItem = await runMockCase({
      params: twoItemParams,
      segRes: {
        state: 'ok',
        effects,
        api_calls: 4,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', playbook: 'transfer', confirmed: 6, confirmedByItem: {}, remaining: 0 },
        truncated: {},
      },
    });
    assert.equal(emptyByItem.returned.status, 'escalate', `empty confirmedByItem must escalate under ${effects}`);
    assert.deepEqual(emptyByItem.returned.confirmed, {});
  }

  // 3. FX.PARTIAL and preflight make_room + fetch preserve scalar confirmed: 6 and confirmedByItem cleanly.
  const partialExact = await runMockCase({
    params: twoItemParams,
    segRes: {
      state: 'ok',
      effects: 'partial',
      api_calls: 4,
      stdout: '',
      stderr: '',
      returned: { status: 'ok', playbook: 'transfer', confirmed: 6, confirmedByItem: { coal: 2, iron_ingot: 4 }, remaining: 0 },
      truncated: {},
    },
  });
  assert.equal(partialExact.state, 'ok');
  assert.equal(partialExact.returned.status, 'ok');
  assert.equal(partialExact.returned.confirmed, 6);
  assert.deepEqual(partialExact.returned.confirmedByItem, { coal: 2, iron_ingot: 4 });

  const preflightFetch = await runMockCase({
    params: twoItemParams,
    emptySlots: 0,
    policy: { allowAutoDrop: true },
    segRes: {
      state: 'ok',
      effects: 'confirmed',
      api_calls: 4,
      stdout: '',
      stderr: '',
      returned: { status: 'ok', playbook: 'transfer', confirmed: 6, confirmedByItem: { coal: 2, iron_ingot: 4 }, remaining: 0 },
      truncated: {},
    },
  });
  assert.equal(preflightFetch.state, 'ok');
  assert.equal(preflightFetch.returned.status, 'ok');
  assert.equal(preflightFetch.returned.confirmed, 6);
  assert.deepEqual(preflightFetch.returned.confirmedByItem, { coal: 2, iron_ingot: 4 });

  // 4. Extra/spoofed keys in confirmedByItem are sanitized and stripped before returning.
  for (const effects of ['confirmed', 'partial']) {
    const sanitized = await runMockCase({
      params: twoItemParams,
      segRes: {
        state: 'ok',
        effects,
        api_calls: 4,
        stdout: '',
        stderr: '',
        returned: {
          status: 'ok',
          playbook: 'transfer',
          confirmed: 16,
          confirmedByItem: { coal: 2, iron_ingot: 4, dirt: 10, broken: 5 },
          remaining: 0,
        },
        truncated: {},
      },
    });
    assert.equal(sanitized.state, 'ok');
    assert.equal(sanitized.returned.status, 'ok');
    assert.deepEqual(sanitized.returned.confirmed, { coal: 2, iron_ingot: 4 });
    assert.deepEqual(sanitized.returned.confirmedByItem, { coal: 2, iron_ingot: 4 });
  }

  // 5. Multi-segment transfer aggregates checkpoint.confirmed across segments.
  const multiSeg = await runMockCase({
    params: twoItemParams,
    segSeq: [
      {
        state: 'ok',
        effects: 'partial',
        api_calls: 2,
        stdout: '',
        stderr: '',
        returned: { status: 'partial', reason: 'paused_by_reflex', confirmed: 2, confirmedByItem: { coal: 2 }, remaining: 4 },
        truncated: {},
      },
      {
        state: 'ok',
        effects: 'confirmed',
        api_calls: 2,
        stdout: '',
        stderr: '',
        returned: { status: 'ok', playbook: 'transfer', confirmed: 4, confirmedByItem: { iron_ingot: 4 }, remaining: 0 },
        truncated: {},
      },
    ],
  });
  assert.equal(multiSeg.state, 'ok');
  assert.equal(multiSeg.returned.status, 'ok');
  assert.deepEqual(multiSeg.returned.confirmed, { coal: 2, iron_ingot: 4 });
  assert.deepEqual(multiSeg.returned.confirmedByItem, { coal: 2, iron_ingot: 4 });
});

test('Wave2-M: MissionSupervisor uses item-catalog harvest mapping without conflating raw_iron with iron_nugget/iron_ingot', async () => {
  const runGather = async (params, confirmed) => {
    const sup = new MissionSupervisor({
      getRunner: () => ({
        async run() {
          return {
            state: 'ok',
            effects: 'confirmed',
            api_calls: 3,
            stdout: '',
            stderr: '',
            returned: { status: 'ok', confirmed, remaining: 0 },
            truncated: {},
          };
        },
      }),
      getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
      getPolicy: () => ({}),
    });
    return sup.start({ playbook: 'gather', params }, { dispatch: async () => ({}) }).done;
  };

  // raw_iron / iron_ore / iron MUST NOT accept iron_nugget or iron_ingot!
  for (const target of ['raw_iron', 'iron_ore', 'iron']) {
    for (const badKey of ['iron_nugget', 'iron_ingot']) {
      const badRes = await runGather({ item: target, net_gain: 4 }, { [badKey]: 4 });
      assert.equal(badRes.returned.status, 'escalate', `${target} must reject ${badKey}`);
      assert.deepEqual(badRes.returned.confirmed, {}, `${target} must strip ${badKey}`);
    }
    const goodRes = await runGather({ item: target, net_gain: 4 }, { raw_iron: 4 });
    assert.equal(goodRes.state, 'ok');
    assert.equal(goodRes.returned.status, 'ok', `${target} must accept raw_iron`);
    assert.deepEqual(goodRes.returned.confirmed, { raw_iron: 4 });
  }

  // Valid natural block drops (stone -> cobblestone, deepslate -> cobbled_deepslate, nether_gold_ore -> gold_nugget) stay valid.
  const stoneDrop = await runGather({ block: 'stone', net_gain: 4 }, { cobblestone: 4 });
  assert.equal(stoneDrop.returned.status, 'ok');
  assert.deepEqual(stoneDrop.returned.confirmed, { cobblestone: 4 });

  const netherGoldDrop = await runGather({ block: 'nether_gold_ore', net_gain: 4 }, { gold_nugget: 4 });
  assert.equal(netherGoldDrop.returned.status, 'ok');
  assert.deepEqual(netherGoldDrop.returned.confirmed, { gold_nugget: 4 });
});

test('gather credits harvest products, not explicitly named source blocks', async () => {
  const run=(params, returned, progress)=>new MissionSupervisor({
    getRunner:()=>({run:async()=>({state:'ok',effects:'confirmed',api_calls:1,
      returned:{status:'ok',remaining:0,...returned},progress})}),
    getBody:()=>({snapshot:()=>({health:20,food:20,emptySlots:10,inventory:{}}),toolSnapshot:()=>({})}),
    getPolicy:()=>({}),
  }).start({playbook:'gather',params},{dispatch:async()=>({})}).done;
  const source={blocks:['grass'],net_gain:1};
  const params={item:'wheat_seeds',...source};

  const wrongItem=await run(params,{confirmed:1,confirmedByItem:{grass:1}});
  assert.equal(wrongItem.returned.status,'escalate');
  assert.equal(wrongItem.returned.reason,'incomplete_objective');

  const mislabeledScalar=await run(params,{confirmed:1},{confirmed:{grass:1}});
  assert.equal(mislabeledScalar.returned.status,'escalate');
  assert.equal(mislabeledScalar.returned.reason,'incomplete_objective');

  const exact=await run(params,{confirmedByItem:{wheat_seeds:1}});
  assert.equal(exact.returned.status,'ok');
  assert.deepEqual(exact.returned.confirmedByItem,{wheat_seeds:1});
  const inferred=await run(source,{confirmedByItem:{wheat_seeds:1}});
  assert.equal(inferred.returned.status,'ok');
  assert.equal((await run(source,{confirmedByItem:{grass:1}})).returned.status,'escalate');
});

test('Wave2-M: MissionSupervisor decouples checkpoint continuation from partial effects using host-verified progress and stops zero-progress loops', async () => {
  // 1. checkpoint + effects:'partial' with host-verified pose/route/item progress via segDispatch continues cleanly and preserves aggEffects:'partial'.
  let seg1Step = 0;
  let hostPos = { x: 0, y: 64, z: 0 };
  let hostInv = {};
  let worldRev = 1;
  const partialCheckpointSup = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        seg1Step += 1;
        if (seg1Step === 1) {
          // Host dispatch observes partial blocked move followed by confirmed route progress & dig gain.
          await opts.dispatch('mc.move', { to: { x: 6, y: 64, z: 0 }, route: 'safe' });
          hostPos = { x: 10, y: 64, z: 0 };
          await opts.dispatch('mc.dig', { pos: { x: 11, y: 64, z: 0 }, collect: true });
          hostInv = { coal: 2 };
          return {
            state: 'ok',
            effects: 'partial',
            api_calls: 4,
            stdout: '',
            stderr: '{"id":"mc.move","status":"blocked","reason":"no_path","effects":"partial"}',
            returned: { status: 'checkpoint', reason: 'budget_slice', confirmed: { coal: 2 }, remaining: 2 },
            truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
          };
        }
        await opts.dispatch('mc.dig', { pos: { x: 12, y: 64, z: 0 }, collect: true });
        hostInv = { coal: 4 };
        return {
          state: 'ok',
          effects: 'confirmed',
          api_calls: 2,
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: { coal: 2 }, remaining: 0 },
          truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
        };
      },
    }),
    getBody: () => ({
      snapshot: () => ({ health: 20, food: 20, emptySlots: 10, pos: { ...hostPos }, inventory: { ...hostInv } }),
      toolSnapshot: () => ({}),
      worldQuery: () => ({ sectionRev: worldRev }),
    }),
    getPolicy: () => ({}),
  });
  let digDispatchCount = 0;
  const cpRes = await partialCheckpointSup.start(
    { playbook: 'gather', params: { item: 'coal', net_gain: 4 } },
    {
      dispatch: async (cap) => {
        if (cap === 'mc.move') return { status: 'blocked', reached: false, reason: 'no_path', effects: 'partial', pos: { x: 6, y: 64, z: 0 } };
        if (cap === 'mc.dig') {
          digDispatchCount += 1;
          return { status: 'ok', broken: true, obtained: 2, effects: 'confirmed' };
        }
        return { status: 'ok', effects: 'confirmed' };
      },
    }
  ).done;
  assert.equal(seg1Step, 2, 'checkpoint with effects:partial and host-verified progress must continue to segment 2');
  assert.equal(digDispatchCount, 2);
  assert.equal(cpRes.state, 'ok');
  assert.equal(cpRes.effects, 'confirmed', 'fully verified multi-segment mission callbacks recovered partial to confirmed');
  assert.equal(cpRes.returned.status, 'ok');
  assert.deepEqual(cpRes.returned.confirmed, { coal: 4 });
  assert.equal(cpRes.compactEligible, true, 'recoverable blocked/partial moves must keep compactEligible=true');

  // 2. Unbacked script remaining:0 with effects:'partial' and ZERO host-verified progress MUST escalate instead of continuing or completing!
  let unbackedRuns = 0;
  const unbackedSup = new MissionSupervisor({
    getRunner: () => ({
      async run() {
        unbackedRuns += 1;
        return {
          state: 'ok',
          effects: 'partial',
          api_calls: 2,
          stdout: '',
          stderr: '',
          returned: { status: 'checkpoint', reason: 'budget_slice', remaining: 0 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({
      snapshot: () => ({ health: 20, food: 20, emptySlots: 10, pos: { x: 0, y: 64, z: 0 }, inventory: {} }),
      toolSnapshot: () => ({}),
      worldQuery: () => ({ sectionRev: 1 }),
    }),
    getPolicy: () => ({}),
  });
  const unbackedRes = await unbackedSup.start(
    { playbook: 'gather', params: { item: 'coal', net_gain: 4 } },
    { dispatch: async () => ({}) }
  ).done;
  assert.equal(unbackedRuns, 1);
  assert.equal(unbackedRes.returned.status, 'escalate');
  assert.equal(unbackedRes.returned.reason, 'partial_unresolved');

  // 3. Repeated zero-progress segment loop: matching pose/exit, target, and worldRev across prior segment stops immediately instead of looping to maxSegments!
  let loopRuns = 0;
  const loopSup = new MissionSupervisor({
    maxSegments: 8,
    getRunner: () => ({
      async run() {
        loopRuns += 1;
        return {
          state: 'ok',
          effects: 'confirmed',
          api_calls: 2,
          stdout: '',
          stderr: '',
          returned: { status: 'checkpoint', reason: 'budget_slice', confirmed: 0, remaining: 4 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({
      snapshot: () => ({ health: 20, food: 20, emptySlots: 10, pos: { x: 5, y: 64, z: 5 }, inventory: {} }),
      toolSnapshot: () => ({}),
      worldQuery: () => ({ sectionRev: 7 }),
    }),
    getPolicy: () => ({}),
  });
  const loopRes = await loopSup.start(
    { playbook: 'gather', params: { item: 'coal', net_gain: 4 } },
    { dispatch: async () => ({}) }
  ).done;
  assert.ok(loopRuns <= 2, `expected repeated zero-progress loop to stop by segment 2, ran ${loopRuns}`);
  assert.equal(loopRes.returned.status, 'escalate');

  // 4. Response compaction deduplicates repeated recoverable blocked/partial move rows while dropping compaction on unknown/error escalation.
  const noisyStderr = Array.from({ length: 12 }, (_, i) =>
    JSON.stringify({ id: 'mc.move', near: { x: i, y: 64, z: 0 }, status: 'blocked', reason: 'no_path', effects: 'partial' })
  ).join('\n');
  const compactSup = new MissionSupervisor({
    getRunner: () => ({
      async run() {
        return Object.defineProperty({
          state: 'ok',
          effects: 'partial',
          api_calls: 12,
          stdout: '',
          stderr: noisyStderr,
          returned: { status: 'ok', confirmed: { coal: 4 }, remaining: 0 },
          truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
        }, 'compactEligible', { value: false });
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: {} }), toolSnapshot: () => ({}) }),
    getPolicy: () => ({}),
  });
  const compacted = await compactSup.start({ playbook: 'gather', params: { item: 'coal', net_gain: 4 } }, { dispatch: async () => ({}) }).done;
  assert.equal(compacted.state, 'ok');
  assert.equal(compacted.effects, 'confirmed');
  assert.equal(compacted.compactEligible, true);
  assert.ok(compacted.stderr.length < noisyStderr.length / 2, 'expected deduplicated compact stderr');
  assert.equal(compacted.stderr.split('\n').filter(Boolean).length, 1);
  assert.deepEqual(compacted.progress?.diagnostic_reasons, { 'mc.move:no_path': 12 });

  // 5. Presentation folds waypoints; recovery needs proof for the same goal.
  const runner = new ScriptRunner({ wallMs: 5000, overrideDir: null });
  try {
    let moveTry = 0;
    const moveRecoveryRes = await runner.run(
      `
        for (let i = 0; i < 6; i++) {
          await mc.move({ near: { x: i, y: 64, z: 0 }, route: 'safe' });
        }
        await mc.move({ near: { x: 10, y: 64, z: 0 }, route: 'safe' });
        return { status: 'ok', confirmed: 1 };
      `,
      (_id, args) => {
        moveTry += 1;
        if (moveTry <= 6) {
          return { status: 'blocked', reached: false, reason: 'no_path', effects: 'partial', pos: args.near };
        }
        return { status: 'ok', reached: true, effects: 'confirmed', pos: args.near };
      }
    );
    assert.equal(moveRecoveryRes.state, 'ok');
    assert.equal(moveRecoveryRes.effects, 'partial');
    assert.equal(moveRecoveryRes.compactEligible, false);
    assert.equal(moveRecoveryRes.progress?.recovered_blocked, undefined);
    assert.equal(moveRecoveryRes.progress?.first_blocker?.reason, 'no_path');
    const moveRows=moveRecoveryRes.stderr.split('\n').filter(Boolean).map(JSON.parse);
    assert.equal(moveRows.length,2);
    const blockers=moveRows.find(row=>row.reason==='no_path');
    assert.equal(blockers.calls,6);
    assert.deepEqual(blockers.pos,{x:0,y:64,z:0});

    const dispatch=(_id,args)=>args.entityId===100 && args.route==='safe'
      ? { status:'blocked', reached:false, reason:'no_path', effects:'partial' }
      : { status:'ok', reached:true, effects:'confirmed' };
    const initial=`await mc.move({entityId:100,route:'safe'}); await mc.move({entityId:200,route:'safe'});`;
    const different=await runner.run(initial,dispatch);
    assert.equal(different.progress?.recovered_blocked,undefined);
    assert.equal(different.progress?.first_blocker?.reason,'no_path');
    const same=await runner.run(`${initial} await mc.move({entityId:100,route:'wilderness'});`,dispatch);
    assert.equal(same.effects,'confirmed','recovered same-goal partial callback to confirmed');
    assert.equal(same.compactEligible,true);
    assert.deepEqual(same.progress?.recovered_blocked,{'mc.move:no_path':1});
    assert.equal(same.progress?.first_blocker,undefined);
  } finally {
    await runner.close();
  }
});

test('Batch1 cleanup: MissionSupervisor skips sustain:food at food >= 18 even when hp <= 12 and allows 3-step recovery chain (food + make_room + tool)', async (t) => {
  // 1. High food (>= 18) with low health (<= 12) triggers natural regen -> does NOT invoke sustain:food.
  {
    const segments = [];
    const body = new FakeBodyAdapter({ inventory: { bread: 4, iron_pickaxe: 1 }, position: { x: 0, y: 64, z: 0 } });
    const origSnap = body.snapshot.bind(body);
    body.snapshot = () => ({ ...origSnap(), health: 10, food: 18, emptySlots: 10 });
    const core = new DaemonCore({
      body,
      runner: {
        start: (opts) => {
          segments.push(opts.playbook);
          return {
            done: Promise.resolve({
              state: 'ok',
              effects: 'confirmed',
              api_calls: 2,
              returned: { status: 'ok', confirmed: { coal: 2 }, remaining: 0 },
            }),
            stop() {},
          };
        },
      },
    });
    t.after(() => core.close());
    await core.call('connect', { profile: 'local' });
    const res = await core.call('run_script', { playbook: 'gather', params: { item: 'coal', net_gain: 2 }, request_id: 'b1-food-skip' });
    assert.equal(res.state, 'ok');
    assert.deepEqual(segments, ['gather']);
  }

  // 2. Three distinct strategies (food + make_room + tool) with 0 failed strategies must NOT falsely trigger two_strategies_exhausted.
  {
    const calls = [];
    const body = new FakeBodyAdapter({ inventory: { bread: 3 }, position: { x: 0, y: 64, z: 0 } });
    const origSnap = body.snapshot.bind(body);
    let bagCleared = false;
    let hasTool = false;
    body.snapshot = () => ({
      ...origSnap(),
      health: 20,
      food: calls.includes('sustain:food') ? 20 : 8,
      emptySlots: bagCleared ? 6 : 1,
    });
    const core = new DaemonCore({
      body,
      runner: {
        start: (opts) => {
          const key = opts.playbook === 'sustain' ? `sustain:${opts.params.needs.join(',')}` : `${opts.playbook}`;
          calls.push(key);
          if (opts.playbook === 'sustain' && opts.params.needs.includes('food')) {
            return { done: Promise.resolve({ state: 'ok', effects: 'confirmed', api_calls: 1, returned: { status: 'ok', food: 20 } }), stop() {} };
          }
          if (opts.playbook === 'transfer') {
            bagCleared = true;
            return { done: Promise.resolve({ state: 'ok', effects: 'confirmed', api_calls: 1, returned: { status: 'ok', emptySlots: 6 } }), stop() {} };
          }
          if (opts.playbook === 'sustain' && opts.params.needs.includes('tool')) {
            hasTool = true;
            return { done: Promise.resolve({ state: 'ok', effects: 'confirmed', api_calls: 2, returned: { status: 'ok', crafted: 'iron_pickaxe' } }), stop() {} };
          }
          if (!bagCleared) {
            return { done: Promise.resolve({ state: 'ok', effects: 'confirmed', api_calls: 1, returned: { status: 'escalate', reason: 'inventory_full', remaining: 1 } }), stop() {} };
          }
          if (!hasTool) {
            return { done: Promise.resolve({ state: 'ok', effects: 'confirmed', api_calls: 1, returned: { status: 'escalate', reason: 'needs_tool', needed_tool: 'iron_pickaxe', remaining: 1 } }), stop() {} };
          }
          return { done: Promise.resolve({ state: 'ok', effects: 'confirmed', api_calls: 2, returned: { status: 'ok', confirmed: { iron_ore: 1 }, remaining: 0 } }), stop() {} };
        },
      },
    });
    t.after(() => core.close());
    await core.call('connect', { profile: 'local' });
    const res = await core.call('run_script', { playbook: 'gather', params: { item: 'iron_ore', net_gain: 1 }, request_id: 'b1-3-strat' });
    assert.equal(res.state, 'ok');
    assert.equal(res.returned.status, 'ok');
    assert.deepEqual(calls, ['sustain:food', 'gather', 'transfer', 'gather', 'sustain:tool', 'gather']);
  }
});

test('V6 B1: MissionSupervisor defers target after 3 consecutive stalls with unchanged inventory/world', async () => {
  const { MemoryStore } = await import('../../dist/daemon/memory-store.js');
  const memoryStore = new MemoryStore();
  let calls = 0;
  const sup = new MissionSupervisor({
    getRunner: () => ({
      async run() {
        calls++;
        return {
          state: 'ok',
          elapsed_ms: 5,
          api_calls: 2,
          effects: 'none',
          stdout: '',
          stderr: '',
          returned: { status: 'escalate', reason: 'out_of_reach', remaining: 4 },
          truncated: {},
        };
      },
    }),
    getBody: () => ({
      snapshot: () => ({ health: 20, food: 20, emptySlots: 10, inventory: { stick: 2 }, dimension: 'overworld' }),
      toolSnapshot: () => ({}),
    }),
    getPolicy: () => ({}),
    getMemoryStore: () => memoryStore,
    getWorldKey: () => 'local',
    stallThreshold: 3,
  });

  const runOnce = () => sup.start({ playbook: 'gather', params: { item: 'iron_ore', net_gain: 4 } }, { dispatch: async () => ({}) }).done;
  const r1 = await runOnce();
  assert.equal(r1.returned.reason, 'out_of_reach');
  const r2 = await runOnce();
  assert.equal(r2.returned.reason, 'out_of_reach');
  const r3 = await runOnce();
  assert.equal(r3.returned.reason, 'stall_deferred');
  assert.equal(r3.returned.stall?.count, 3);
  assert.equal(calls, 3);
});

