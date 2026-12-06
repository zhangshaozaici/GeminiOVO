import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DaemonCore, MemoryStore, MissionSupervisor,
  buildCompactEscalationReceipt, resolveAvoidHeading, suggestEscalationDecision,
} from '../../dist/daemon/index.js';
import {
  ContractError, EFFECT_CERTAINTY as FX, ERROR_CODES as E, LIMITS,
  normalizeRunScriptInvocation, validateCapabilityArgs,
} from '../../dist/contracts/index.js';
import { loadPlaybookRuntime } from '../../dist/runner/playbook-loader.js';
import { ScriptRunner } from '../../dist/runner/index.js';
import { PLAYBOOK_MODULES, createHelpers } from '../../dist/runner/playbooks/index.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { OwnerRegistry } from '../../dist/policy/index.js';

const pt = (x, y = 64, z = 0) => ({ x, y, z });
const ref = (id, key = 'anchor') => ({ $ref: `${id}.${key}` });
const noopDispatch = async () => ({});
const readStep = (id, expect = { item: 'wheat_seeds', min: 1 }) => ({ id, code: 'return true;', expect });

function makeTempDir(t, prefix = 'gemini-ovo-ms-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSeg(returned, { progress, compactEligible, phases, ...rest } = {}) {
  const seg = { state: 'ok', elapsed_ms: 5, api_calls: 2, effects: FX.CONFIRMED, stdout: '', stderr: '', truncated: {}, ...rest, returned };
  if (progress !== undefined) Object.defineProperty(seg, 'progress', { value: progress });
  if (compactEligible !== undefined) Object.defineProperty(seg, 'compactEligible', { value: compactEligible });
  if (phases !== undefined) Object.defineProperty(seg, 'phases', { value: phases });
  return seg;
}

function makeBody(state = {}) {
  const s = { health: 20, food: 20, emptySlots: 10, yaw: 0, pos: pt(0), dimension: 'overworld', inventory: {}, epoch: 1, sectionRev: 1, toolSnapshot: {}, ...state };
  return {
    state: s, get epoch() { return s.epoch; },
    snapshot: () => ({ health: s.health, food: s.food, emptySlots: s.emptySlots, yaw: s.yaw, pos: s.pos ? { ...s.pos } : null, dimension: s.dimension, inventory: { ...s.inventory }, ...(s.lastDeathHint ? { lastDeathHint: s.lastDeathHint } : {}) }),
    toolSnapshot: () => ({ ...s.toolSnapshot }),
    worldQuery: () => ({ sectionRev: s.sectionRev }),
  };
}

function makeSup({ run, start, seq, body, policy = {}, ...opts } = {}) {
  let idx = 0;
  const b = body ?? makeBody();
  const runner = start ? { start } : { async run(o) { return seq ? seq[Math.min(idx++, seq.length - 1)] : run(o); } };
  return new MissionSupervisor({ getRunner: () => runner, getBody: () => b, getPolicy: () => (typeof policy === 'function' ? policy() : policy), ...opts });
}

const runMission = (playbook, params, supOpts, startOpts = {}) =>
  makeSup(supOpts).start({ playbook, params }, { dispatch: noopDispatch, ...startOpts }).done;

async function makePlanRig(t, options = {}) {
  const dir = makeTempDir(t, 'gemini-ovo-plan-');
  const body = options.body ?? new FakeBodyAdapter({ position: pt(0.5, 64, 0.5), inventory: { wheat_seeds: 2 } });
  const core = new DaemonCore({ body, owners: new OwnerRegistry({ owners: ['Alex'] }), ambientChat: false, tracePath: null, metricsPath: null, memoryDir: dir, playbookOverrideDir: dir, ...options });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });
  return {
    dir, body, core,
    start: (request_id, steps, opts) => core.call('run_script', { request_id, pipeline: { op: 'start', steps, silent: true } }, opts),
    append: (request_id, plan_id, expected_rev, steps) => core.call('run_script', { request_id, pipeline: { op: 'append', plan_id, expected_rev, steps } }),
    revise: (request_id, plan_id, expected_rev, tail) => core.call('run_script', { request_id, pipeline: { op: 'revise', plan_id, expected_rev, tail } }),
    resume: (request_id, plan_id, expected_rev) => core.call('run_script', { request_id, pipeline: { op: 'resume', plan_id, expected_rev } }),
    status: (plan_id) => core.call('status', { plan_id }),
    stop: (plan_id) => core.call('stop', plan_id ? { plan_id } : {}),
  };
}

// ============================================================================
// Part A: MissionSupervisor
// ============================================================================

test('resolveAvoidHeading & make_room recovery canonicalize yaw/vectors to { x, z }', async () => {
  const fromSnap = resolveAvoidHeading(null, { yaw: 0 });
  assert.deepEqual(fromSnap, { x: 0, z: -1 });
  assert.equal(Object.is(fromSnap.x, 0), true);
  assert.deepEqual(validateCapabilityArgs('mc.drop', { auto: true, stepAway: true, avoidHeading: fromSnap }).avoidHeading, { x: 0, z: -1 });

  const fromYawObj = resolveAvoidHeading({ avoidHeading: { yaw: Math.PI / 2 } }, { yaw: 0 });
  assert.deepEqual(fromYawObj, { x: -Math.sin(Math.PI / 2) || 0, z: -Math.cos(Math.PI / 2) || 0 });
  assert.ok(validateCapabilityArgs('mc.drop', { auto: true, stepAway: true, avoidHeading: fromYawObj }).avoidHeading);

  const fromDxDz = resolveAvoidHeading({ workHeading: { dx: 1, dz: -0 } }, null);
  assert.deepEqual([fromDxDz, Object.is(fromDxDz.z, 0)], [{ x: 1, z: 0 }, true]);
  assert.deepEqual(resolveAvoidHeading({ checkpoint: { avoidHeading: 0 } }, null), { x: 0, z: -1 });

  for (const [a, b] of [
    [{ avoidHeading: { x: 0, z: 0 } }, null], [{ avoidHeading: { yaw: 0, x: 1, z: 0 } }, null],
    [{ avoidHeading: { x: 1, z: 0, y: 0 } }, null], [{ avoidHeading: { x: 1, dz: 0 } }, null],
    [null, { yaw: NaN }], [null, null],
  ]) assert.equal(resolveAvoidHeading(a, b), undefined);

  const calls = [];
  let gN = 0;
  const body = makeBody({ emptySlots: 4, yaw: 0 });
  const res = await runMission('gather', { item: 'coal', net_gain: 8 }, {
    body, policy: { allowAutoDrop: true, keepItems: [] },
    run: async (o) => {
      calls.push({ playbook: o.playbook, params: o.params });
      if (o.playbook === 'gather') {
        if (++gN === 1) { body.state.emptySlots = 0; return makeSeg({ status: 'blocked', reason: 'inventory_full', confirmed: { coal: 2 }, remaining: 6 }); }
        return makeSeg({ status: 'ok', confirmed: { coal: 6 }, remaining: 0 });
      }
      body.state.emptySlots = 4;
      return makeSeg({ status: 'ok', confirmed: 1, remaining: 0 });
    },
  });
  assert.deepEqual([res.state, calls.map((c) => c.playbook), calls[1].params.mode, calls[1].params.avoidHeading], ['ok', ['gather', 'transfer', 'gather'], 'make_room', { x: 0, z: -1 }]);
  assert.deepEqual(validateCapabilityArgs('mc.drop', { auto: true, stepAway: true, avoidHeading: calls[1].params.avoidHeading }).avoidHeading, { x: 0, z: -1 });
});

test('segDispatch enforces deadline, stop, softYield, budgets, local TIMEOUT, admission & missing runner', async () => {
  const fwd = [], caught = [];
  let bAfter = null;
  const dlRes = await runMission('survey', {}, {
    wallMs: 30, maxWriteCalls: 10, maxReadCalls: 10,
    start(o) {
      const task = Promise.withResolvers();
      setTimeout(async () => {
        for (const [cap, args] of [['mc.dig', { pos: pt(1) }], ['mc.observe', { what: 'state' }]]) {
          try { await o.dispatch(cap, args); } catch (err) { caught.push({ code: err?.code, message: err?.message }); }
        }
        bAfter = { ...o.runtimeCtx.checkpoint.budget };
        task.resolve(makeSeg({ status: 'ok' }, { api_calls: 0 }));
      }, 55);
      return { pid: 1, done: task.promise, stop() {} };
    },
  }, { dispatch: async (cap) => (fwd.push(cap), { effects: FX.CONFIRMED }) });
  assert.deepEqual([fwd.length, caught.map((e) => e.code), bAfter.usedWriteCalls, bAfter.usedReadCalls, dlRes.error.code], [0, [E.TIMEOUT, E.TIMEOUT], 0, 0, E.TIMEOUT]);
  assert.match(caught[0].message, /30ms/);

  for (const mode of ['stop', 'softYield']) {
    const f = [];
    let err = null, bSnap = null;
    const handle = makeSup({
      wallMs: 5000, maxWriteCalls: 10, maxReadCalls: 10,
      start(o) {
        const task = Promise.withResolvers();
        const trig = () => { try { o.dispatch('mc.dig', { pos: pt(2) }); } catch (e) { err = e; } bSnap = { ...o.runtimeCtx.checkpoint.budget }; task.resolve(makeSeg(null, { state: 'stopped', api_calls: 0 })); return task.promise; };
        return { pid: 2, done: task.promise, stop: trig, softYield: trig };
      },
    }).start({ playbook: 'survey', params: {} }, { dispatch: async (cap) => (f.push(cap), {}) });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual([handle.pid, (await handle[mode]()).state, f.length, err?.code, bSnap.usedWriteCalls], [2, 'stopped', 0, E.INTERRUPTED, 0]);
    if (mode === 'softYield') assert.equal(err?.details?.reason, 'yielded_to_owner');
  }

  const bErrs = [];
  await runMission('survey', {}, {
    maxWriteCalls: 1, maxReadCalls: 1,
    run: async (o) => {
      await o.dispatch('mc.dig', { pos: pt(1) });
      try { await o.dispatch('mc.dig', { pos: pt(2) }); } catch (e) { bErrs.push(e.code); }
      await o.dispatch('mc.observe', { what: 'state' });
      try { await o.dispatch('mc.observe', { what: 'state' }); } catch (e) { bErrs.push(e.code); }
      return makeSeg({ status: 'ok', candidates: [], count: 0 });
    },
  });
  assert.deepEqual(bErrs, [E.LIMIT_EXCEEDED, E.LIMIT_EXCEEDED]);
  assert.equal((await new MissionSupervisor({ getRunner: () => ({}), getBody: () => makeBody() }).start({ playbook: 'survey', params: {} }, { dispatch: noopDispatch }).done).error.code, E.API_UNKNOWN);

  const localTo = await runMission('travel', { to: pt(100) }, { wallMs: 5000, run: async () => makeSeg(null, { state: 'error', effects: 'none', error: { code: E.TIMEOUT, message: 'Navigation segment timed out', retryable: true } }) });
  assert.deepEqual([localTo.error.message, localTo.returned.reason], ['Navigation segment timed out', E.TIMEOUT]);

  const recCalls = [], recBody = makeBody({ emptySlots: 4 });
  const recOk = await runMission('gather', { item: 'coal', net_gain: 1 }, {
    wallMs: 5000, body: recBody, policy: { allowAutoDrop: true, keepItems: [] },
    run: async (o) => {
      recCalls.push(o.playbook);
      if (o.playbook === 'gather' && recCalls.length === 1) { recBody.state.emptySlots = 0; return makeSeg({ status: 'blocked', reason: 'inventory_full' }, { effects: 'none', error: { code: E.TIMEOUT, message: 'Sub-step timed out', retryable: true } }); }
      if (o.playbook === 'transfer') recBody.state.emptySlots = 4;
      return makeSeg({ status: 'ok', confirmed: 1, remaining: 0 });
    },
  });
  assert.deepEqual([recOk.state, recCalls], ['ok', ['gather', 'transfer', 'gather']]);

  assert.equal((await runMission('survey', {}, { run: async () => makeSeg({ status: 'ok' }) }, { checkAdmission: () => { throw new ContractError(E.EPOCH_STALE, 'Epoch changed'); } })).error.code, E.EPOCH_STALE);
  let admN = 0;
  const admUnk = await runMission('gather', { item: 'coal', net_gain: 2 }, { run: async () => makeSeg({ status: 'ok', confirmed: { coal: 2 }, remaining: 0 }, { effects: FX.UNKNOWN }) }, { checkAdmission: () => { if (++admN >= 3) throw new ContractError(E.EPOCH_STALE, 'Mid-seg'); } });
  assert.deepEqual([admUnk.effects, admUnk.returned.status], [FX.UNKNOWN, 'escalate']);
});

test('loadPlaybookRuntime lazily evaluates __PLAYBOOK_FACTORIES on demand and caches loaded modules', async (t) => {
  const dir = makeTempDir(t, 'gemini-ovo-p23a-');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'survey.js'), `globalThis.__pb=(globalThis.__pb||{});globalThis.__pb.survey=(globalThis.__pb.survey||0)+1;export const META=Object.freeze({id:'survey',version:2});export async function run(p){return {status:'ok',initCount:globalThis.__pb.survey,q:p.q??null};}`, 'utf8');
  writeFileSync(join(dir, 'gather.js'), `globalThis.__pb=(globalThis.__pb||{});globalThis.__pb.gather=(globalThis.__pb.gather||0)+1;throw new Error('gather-eval-boom');export const META=Object.freeze({id:'gather',version:2});export async function run(){return {status:'ok'};}`, 'utf8');
  writeFileSync(join(dir, 'place.js'), `export async function run(){const = 1;}`, 'utf8');

  const rt = loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  assert.ok(/__PLAYBOOK_FACTORIES/.test(rt.preloadCode) && /__PLAYBOOK_CACHE/.test(rt.preloadCode) && /function __loadPlaybook\(id\)/.test(rt.preloadCode) && !/const __PLAYBOOKS\b/.test(rt.preloadCode) && rt.overrideErrors.place);
  assert.throws(() => loadPlaybookRuntime({ overrideDir: dir, playbook: 'place' }), { code: E.BAD_ARGUMENT });

  const runner = new ScriptRunner({ wallMs: 5000, overrideDir: dir });
  t.after(() => runner.close());
  const sRes = await runner.run({ playbook: 'survey', params: { q: 'lazy' } }, () => ({}));
  assert.deepEqual([sRes.returned.initCount, sRes.returned.q], [1, 'lazy']);

  const insp = await runner.run({
    includePlaybooks: true,
    code: `const before={...(globalThis.__pb||{})}, meta1=lib.meta('survey'), afterMeta={...(globalThis.__pb||{})}, run1=await lib.run('survey',{q:'cached'}), afterRun={...(globalThis.__pb||{})}, brokenMeta=lib.meta('place');
      let brokenRunErr=null, gatherErr=null; try{await lib.run('place');}catch(e){brokenRunErr=e.message;} try{await lib.run('gather');}catch(e){gatherErr=e.message;}
      return {before,meta1,afterMeta,run1,afterRun,brokenMeta,brokenRunErr,gatherErr,gatherCount:globalThis.__pb?.gather??0};`,
  }, () => ({}));
  assert.deepEqual([insp.returned.before, insp.returned.meta1, insp.returned.afterMeta, insp.returned.run1.initCount, insp.returned.afterRun], [{}, { id: 'survey', version: 2, overridden: true }, { survey: 1 }, 1, { survey: 1 }]);
  assert.deepEqual([insp.returned.brokenMeta, insp.returned.gatherErr, insp.returned.gatherCount], [{ id: 'place', version: 1, broken: true, overridden: false }, 'gather-eval-boom', 1]);
  assert.match(insp.returned.brokenRunErr, /Invalid playbook override "place"/);
});

test('bookState round-trips <=1KB without double-counting and tracks active mission progress', async () => {
  const seen = [], prog = [];
  let gCall = 0;
  const body = makeBody({ emptySlots: 4 });
  const hugeC = Array.from({ length: 80 }, (_, i) => `${i},64,${i}_extra_cluster_key`);
  const hugeD = Array.from({ length: 80 }, (_, i) => 1000 + i);
  const sup = makeSup({
    body, policy: { allowAutoDrop: true, keepItems: [] },
    run: async (o) => {
      prog.push(sup.getActiveMissionProgress());
      seen.push({ playbook: o.playbook, params: structuredClone(o.params), bookState: o.runtimeCtx?.checkpoint?.bookState ? structuredClone(o.runtimeCtx.checkpoint.bookState) : undefined });
      if (o.playbook === 'gather') {
        if (++gCall === 1) { body.state.emptySlots = 0; return makeSeg({ status: 'blocked', reason: 'inventory_full', confirmed: { raw_iron: 3 }, remaining: 7, checkpoint: { bookState: { failedClusters: hugeC, failedDropIds: hugeD, blocksBrokenUsed: 6 } } }); }
        if (gCall === 2) return makeSeg({ status: 'checkpoint', confirmed: { raw_iron: 4 }, remaining: 3, bookState: { failedClusters: ['new_cluster'], failedDropIds: [9999], blocksBrokenUsed: 11 } });
        return makeSeg({ status: 'ok', confirmed: { raw_iron: 3 }, remaining: 0 });
      }
      body.state.emptySlots = 4;
      return makeSeg({ status: 'ok' });
    },
  });
  assert.equal(sup.getActiveMissionProgress(), null);
  const res = await sup.start({ playbook: 'gather', params: { item: 'raw_iron', net_gain: 10, maxBreakBudget: 20 } }, { dispatch: noopDispatch }).done;

  assert.deepEqual([res.state, sup.getActiveMissionProgress(), seen.map((s) => s.playbook), seen[1].bookState], ['ok', null, ['gather', 'transfer', 'gather', 'gather'], undefined]);
  assert.deepEqual([prog[0], prog[2], prog[3]], [
    { playbook: 'gather', item: 'raw_iron', target: 10, confirmed: 0, remaining: 10 },
    { playbook: 'gather', item: 'raw_iron', target: 10, confirmed: 3, remaining: 7 },
    { playbook: 'gather', item: 'raw_iron', target: 10, confirmed: 7, remaining: 3 },
  ]);
  for (const idx of [2, 3]) assert.ok(Buffer.byteLength(JSON.stringify(seen[idx].bookState), 'utf8') <= 1024);
  assert.deepEqual([seen[2].bookState.blocksBrokenUsed, seen[2].params.net_gain, seen[2].params.maxBreakBudget], [6, 7, 20]);
  assert.deepEqual([seen[3].bookState.blocksBrokenUsed, seen[3].params.net_gain, seen[3].params.maxBreakBudget], [11, 3, 20]);
  assert.ok(seen[3].bookState.failedClusters.includes('new_cluster') && seen[3].bookState.failedDropIds.includes(9999));
  assert.deepEqual(res.returned.confirmed, { raw_iron: 10 });

  sup._activeMission = { invocation: { playbook: 'place', params: { count: 5 } }, checkpoint: { book: 'place', confirmed: { placed: 2 } }, primaryCheckpoint: { confirmed: { placed: 2 } } };
  assert.deepEqual(sup.getActiveMissionProgress(), { playbook: 'place', item: null, target: 5, confirmed: 2, remaining: 3 });
  sup._activeMission.primaryCheckpoint.confirmed = { custom: 4 };
  assert.deepEqual(sup.getActiveMissionProgress(), { playbook: 'place', item: null, target: 5, confirmed: 4, remaining: 1 });
  sup._activeMission.invocation.params = {};
  assert.equal(sup.getActiveMissionProgress(), null);
  sup._activeMission = null;
});

test('tool recovery forwards durability, tier, camelCase flags, diamond rules, and maxBreakBudget resume', async () => {
  for (const [reported, expected] of [[12, 12], [undefined, 6], [0, undefined]]) {
    const calls = [];
    const r = await runMission('gather', { item: 'diamond', net_gain: 1, minDurability: 6, allowToolCraft: false }, {
      run: async ({ playbook, params }) => {
        calls.push({ playbook, params });
        return makeSeg(calls.length === 1 ? { status: 'escalate', reason: 'needs_tool', minToolTier: 3, minDurability: reported, remaining: 1 } : { status: 'ok', confirmed: playbook === 'sustain' ? 1 : { diamond: 1 }, remaining: 0 });
      },
    });
    assert.equal(r.state, 'ok');
    assert.deepEqual(calls[1].params, { needs: ['tool'], minToolTier: 3, allowChestSearch: true, maxCrafts: 0, ...(expected !== undefined && { minDurability: expected }) });
  }

  const runTool = async ({ params, esc, sustain = null, ok = null, policy = {}, validate = true }) => {
    const calls = [];
    const inv = validate ? normalizeRunScriptInvocation({ playbook: 'gather', params }) : { playbook: 'gather', params };
    const res = await makeSup({
      policy,
      run: async (o) => {
        calls.push({ playbook: o.playbook, params: structuredClone(o.params) });
        if (o.playbook === 'gather' && calls.length === 1) return makeSeg(esc, { effects: 'none' });
        if (o.playbook === 'sustain' && sustain) return makeSeg(sustain, { effects: 'none' });
        return makeSeg(ok);
      },
    }).start(inv, { dispatch: noopDispatch }).done;
    return { calls, res };
  };

  const iron = await runTool({ params: { item: 'diamond_ore', net_gain: 4 }, esc: { status: 'escalate', reason: 'needs_tool', toolItem: 'iron_pickaxe', minToolTier: 3, remaining: 4 }, ok: { status: 'ok', confirmed: { diamond: 4 }, remaining: 0 } });
  assert.deepEqual([iron.res.state, iron.calls[1].params.toolItem, iron.calls[1].params.minToolTier, iron.calls[1].params.allowChestSearch], ['ok', 'iron_pickaxe', 3, true]);

  const obs = await runTool({ params: { item: 'obsidian', net_gain: 4 }, esc: { status: 'escalate', reason: 'needs_tool', minToolTier: 4, remaining: 4 }, sustain: { status: 'escalate', reason: 'diamond_craft_requires_authorization' }, policy: { allowDiamondCraft: false } });
  assert.deepEqual([obs.calls.map((c) => c.playbook), obs.calls[1].params.allowDiamondCraft, obs.res.returned.reason, obs.res.returned.decision], [['gather', 'sustain'], undefined, 'diamond_craft_requires_approval', 'confirm_diamond_spend']);

  const bud = await runTool({ validate: false, params: { item: 'obsidian', net_gain: 2, allowDiamondCraft: false, craftBudget: ['diamond', 'stick'] }, esc: { status: 'escalate', reason: 'needs_tool', toolItem: 'diamond_pickaxe', minToolTier: 4, remaining: 2 }, sustain: { status: 'escalate', reason: 'diamond_craft_requires_approval' }, policy: { allowDiamondCraft: false } });
  assert.deepEqual([bud.calls[1].params.craftBudget, bud.res.returned.reason], [['stick'], 'diamond_craft_requires_approval']);

  const auth = await runTool({ params: { item: 'obsidian', net_gain: 2 }, esc: { status: 'escalate', reason: 'needs_tool', needed_tool: 'diamond_pickaxe', minToolTier: 4, remaining: 2 }, ok: { status: 'ok', confirmed: 2, remaining: 0 }, policy: { allowDiamondCraft: true } });
  assert.deepEqual([auth.res.state, auth.calls[1].params.toolItem, auth.calls[1].params.allowDiamondCraft], ['ok', 'diamond_pickaxe', true]);

  const diaBorrow = await runTool({ params: { item: 'obsidian', net_gain: 2, allowDiamondCraft: false }, esc: { status: 'escalate', reason: 'needs_tool', toolItem: 'diamond_pickaxe', minToolTier: 4, remaining: 2 }, ok: { status: 'ok', confirmed: { obsidian: 2 }, remaining: 0 }, policy: { allowDiamondCraft: false } });
  assert.deepEqual([diaBorrow.res.state, diaBorrow.calls[1].params.allowDiamondCraft], ['ok', undefined]);

  const noCraftOk = await runTool({ params: { item: 'iron_ore', net_gain: 3, allowToolCraft: false }, esc: { status: 'escalate', reason: 'needs_tool', toolItem: 'stone_pickaxe', minToolTier: 2, remaining: 3 }, ok: { status: 'ok', confirmed: { raw_iron: 3 }, remaining: 0 } });
  assert.deepEqual([noCraftOk.res.state, noCraftOk.calls[1].params.maxCrafts], ['ok', 0]);

  const noCraftFail = await runTool({ params: { item: 'iron_ore', net_gain: 3, allowToolCraft: false }, esc: { status: 'escalate', reason: 'needs_tool', toolItem: 'stone_pickaxe', minToolTier: 2, remaining: 3 }, sustain: { status: 'escalate', reason: 'craft_budget_exhausted' } });
  assert.equal(noCraftFail.res.returned.reason, 'craft_budget_exhausted');

  const noRoomCalls = [];
  const noRoom = await makeSup({ body: makeBody({ emptySlots: 1 }), policy: { allowAutoDrop: true }, run: async (o) => (noRoomCalls.push(o.playbook), makeSeg({ status: 'escalate', reason: 'inventory_full', remaining: 4 }, { effects: 'none' })) })
    .start(normalizeRunScriptInvocation({ playbook: 'gather', params: { item: 'coal', net_gain: 4, allowMakeRoom: false } }), { dispatch: noopDispatch }).done;
  assert.deepEqual([noRoomCalls, noRoom.returned.reason], [['gather'], 'inventory_full']);

  const f4Seen = [];
  const f4Res = await makeSup({
    run: async (o) => {
      const used = o.runtimeCtx?.checkpoint?.bookState?.blocksBrokenUsed ?? 0;
      f4Seen.push({ ceiling: o.params.maxBreakBudget, used, rem: o.params.maxBreakBudget - used });
      return f4Seen.length === 1 ? makeSeg({ status: 'checkpoint', reason: 'budget_slice', confirmed: { coal: 4 }, remaining: 4, bookState: { blocksBrokenUsed: 5 } }) : makeSeg({ status: 'ok', confirmed: { coal: 4 }, remaining: 0, bookState: { blocksBrokenUsed: 10 } });
    },
  }).start(normalizeRunScriptInvocation({ playbook: 'gather', params: { item: 'coal', net_gain: 8, maxBreakBudget: 10 } }), { dispatch: noopDispatch }).done;
  assert.deepEqual([f4Res.state, f4Seen[1], f4Res.returned.confirmed], ['ok', { ceiling: 10, used: 5, rem: 5 }, { coal: 8 }]);
});

test('pre-flight food/room, reflex pause & combat waitForResume, drop hints, and travel edit allowance', async () => {
  for (const [pb, params, ret] of [
    ['produce', { item: 'iron_ingot', count: 2 }, { confirmed: { iron_ingot: 2 }, remaining: 0 }],
    ['place', { block: 'cobblestone', cells: [pt(1, 64, 1)] }, { confirmed: 1, remaining: 0 }],
    ['travel', { to: pt(20) }, { reached: true, arrived: true, remaining: 0, confirmed: 1, pos: pt(20) }],
    ['tend', { target: 'wheat' }, { confirmed: 1, remaining: 0 }],
  ]) {
    const seq = [], body = makeBody({ food: 8, emptySlots: 8, inventory: { bread: 4 }, toolSnapshot: { food: { safeCount: 4 } } });
    const r = await runMission(pb, params, { body, policy: { allowAutoDrop: true }, run: async (o) => { seq.push(o.playbook); if (o.playbook === 'sustain') body.state.food = 20; return makeSeg({ status: 'ok', ...(o.playbook === 'sustain' ? {} : ret) }); } });
    assert.deepEqual([r.state, seq], ['ok', ['sustain', pb]]);
  }

  for (const [pb, params, expectRoom, ret] of [
    ['tend', { target: 'wheat' }, true, { confirmed: 1, remaining: 0 }],
    ['produce', { item: 'torch', count: 4 }, true, { confirmed: { torch: 4 }, remaining: 0 }],
    ['transfer', { mode: 'fetch', items: [{ item: 'iron_ingot', count: 4 }] }, true, { confirmed: { iron_ingot: 4 }, remaining: 0 }],
    ['transfer', { mode: 'stash', items: [{ item: 'cobblestone', count: 4 }] }, false, { confirmed: { cobblestone: 4 }, remaining: 0 }],
    ['survey', { targets: ['#ores'] }, false, { candidates: [], count: 0, remaining: 0 }],
  ]) {
    const seq = [], body = makeBody({ emptySlots: 0, inventory: { cobblestone: 4 } });
    const r = await runMission(pb, params, {
      body, policy: { allowAutoDrop: true },
      run: async (o) => {
        seq.push(`${o.playbook}:${o.params?.mode ?? ''}`);
        if (o.playbook === 'transfer' && o.params?.mode === 'make_room') { body.state.emptySlots = 4; return makeSeg({ status: 'ok', confirmed: 4, remaining: 0, checkpoint: { freeSlots: 4 } }); }
        return makeSeg({ status: 'ok', ...ret });
      },
    });
    assert.deepEqual([r.state, seq], ['ok', expectRoom ? ['transfer:make_room', `${pb}:${params.mode ?? ''}`] : [`${pb}:${params.mode ?? ''}`]]);
  }

  const rSeen = [];
  let att = 0, paused = false;
  const gate = Promise.withResolvers();
  const okP = runMission('gather', { item: 'coal', net_gain: 6 }, {
    run: async (o) => {
      att++; rSeen.push({ netGain: o.params.net_gain, bookState: o.runtimeCtx?.checkpoint?.bookState });
      if (att === 1) paused = true;
      return att <= 2 ? makeSeg({ status: 'partial', reason: 'paused_by_reflex', confirmed: { coal: 2 }, remaining: 6 - att * 2, checkpoint: { bookState: { failedClusters: [`c${att}`], blocksBrokenUsed: att * 2 } } }, { effects: FX.PARTIAL }) : makeSeg({ status: 'ok', confirmed: { coal: 2 }, remaining: 0 });
    },
  }, { waitForResume: () => (paused ? gate.promise : null) });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(att, 1);
  paused = false; gate.resolve();
  const okR = await okP;
  assert.deepEqual([okR.state, att, rSeen[1].netGain, rSeen[2].bookState, okR.returned.confirmed], ['ok', 3, 4, { failedClusters: ['c1', 'c2'], blocksBrokenUsed: 4 }, { coal: 6 }]);

  let capN = 0, unkN = 0;
  assert.deepEqual([(await runMission('gather', { item: 'coal', net_gain: 5 }, { maxSegments: 6, run: async () => (capN++, makeSeg({ status: 'blocked', reason: 'paused_by_reflex', remaining: 5 })) })).returned.reason, capN], ['max_segments_reached', 6]);
  const unkR = await runMission('gather', { item: 'coal', net_gain: 5 }, { run: async () => (unkN++, makeSeg({ status: 'blocked', reason: 'paused_by_reflex', remaining: 5 }, { effects: FX.UNKNOWN })) });
  assert.deepEqual([unkN, unkR.effects, unkR.returned.status], [1, FX.UNKNOWN, 'escalate']);

  const baseAnchor = { x: 8, y: 64, z: 1, dimension: 'overworld', radius: 24 };
  const lastDeathHint = { pos: pt(3, 66, 7), dimension: 'overworld', at: 200, source: 'observed_pose', hintOnly: true };
  const dropRes = await makeSup({
    body: makeBody({ pos: lastDeathHint.pos, lastDeathHint }), policy: { baseAnchor },
    run: async ({ runtimeCtx }) => { assert.deepEqual([runtimeCtx.policy.baseAnchor, runtimeCtx.snapshot.baseAnchor, runtimeCtx.snapshot.lastDeathHint], [baseAnchor, baseAnchor, lastDeathHint]); return makeSeg({ status: 'ok', confirmed: 1, confirmedByItem: { iron_ore: 1 }, remaining: 0 }); },
  }).start(normalizeRunScriptInvocation({ playbook: 'gather', params: { item: 'iron_ore', recoverDrops: true } }), { objectiveState: { spentEdits: { broken: 0, placed: 0 } }, onVerified: () => assert.fail('must not verify') }).done;
  assert.deepEqual([dropRes.returned.reason, dropRes.returned.confirmed], ['incomplete_objective', {}]);

  for (const pending of [false, true]) {
    const start = pt(0), mid = pt(1), target = pt(3), body = makeBody({ pos: start }), segs = [];
    let verified = false;
    const r = await runMission('travel', { to: target, route: 'wilderness', maxBreak: 2 }, {
      body, policy: { home: target, defensiveEditAllowance: 2 },
      run: async ({ params, dispatch, runtimeCtx }) => {
        segs.push({ pos: runtimeCtx.snapshot.pos, maxBreak: params.maxBreak });
        assert.deepEqual([runtimeCtx.policy.home, runtimeCtx.snapshot.defensiveEditAllowance], [target, 2]);
        const mv = await dispatch('mc.move', { to: params.to });
        return makeSeg(mv.reached ? { status: 'ok', confirmed: 1, remaining: 0 } : { status: 'blocked', reason: 'paused_by_reflex', remaining: 2 });
      },
    }, {
      dispatch: () => segs.length > 1 ? ((body.state.pos = target), { reached: true, effects: FX.CONFIRMED }) : ((body.state.pos = mid), { pos: mid, dispatch: 'sent', reason: 'paused_by_reflex', hasPendingMutation: pending, edits: { broken: 1 } }),
      onVerified: () => { verified = true; },
    });
    assert.deepEqual([segs, r.effects, verified], [pending ? [{ pos: start, maxBreak: 2 }] : [{ pos: start, maxBreak: 2 }, { pos: mid, maxBreak: 1 }], pending ? FX.UNKNOWN : FX.CONFIRMED, !pending]);
  }
});

test('escalation decisions, error code mapping, recovery failure chains, and Batch1 3-step recovery', async (t) => {
  for (const [k, v] of [['bed_unsafe_dimension', 'do_not_sleep_in_nether_or_end'], ['no_fuel', 'supply_fuel_for_furnace'], ['no_safe_disposal', 'move_to_open_space_or_chest'], ['owner_halt_unacknowledged', 'acknowledge_owner_halt'], ['paused_by_reflex', 'clear_threat_before_resuming']]) assert.equal(suggestEscalationDecision(k), v);
  const arrR = buildCompactEscalationReceipt({ playbook: 'produce', reason: 'no_fuel', decision: ['add_coal_to_furnace', 'mine_nearby_coal'] });
  assert.ok(Buffer.byteLength(JSON.stringify(arrR), 'utf8') < 400);
  assert.deepEqual(arrR.decision, ['add_coal_to_furnace', 'mine_nearby_coal']);

  const bedRes = await runMission('sustain', { needs: ['rest'] }, { run: async () => makeSeg({ status: 'escalate', reason: 'bed_unsafe_dimension', decision: ['return_to_overworld_to_sleep'] }, { effects: 'none' }) });
  assert.deepEqual([bedRes.returned.reason, bedRes.returned.decision, bedRes.error.code], ['bed_unsafe_dimension', ['return_to_overworld_to_sleep'], E.OBJECTIVE_BLOCKED]);

  const supC = makeSup();
  for (const [fx, reason, code] of [[FX.UNKNOWN, 'any', E.UNCONFIRMED_EFFECT], [FX.CONFIRMED, 'protected_region', E.PROTECTED_REGION], [FX.CONFIRMED, 'no_path', E.NO_PATH], [FX.CONFIRMED, 'out_of_reach', E.OUT_OF_REACH], [FX.CONFIRMED, 'policy_denied', E.POLICY_DENIED], [FX.CONFIRMED, 'wall_clock_exhausted', E.TIMEOUT], [FX.CONFIRMED, 'custom_blocker', E.OBJECTIVE_BLOCKED]]) {
    assert.equal(supC._resolveEscalationErrorCode(fx, reason), code);
  }

  const recSeq = [];
  const recPause = await runMission('gather', { item: 'coal', net_gain: 2 }, {
    body: makeBody({ food: 8, inventory: { bread: 2 }, toolSnapshot: { food: { safeCount: 2 } } }),
    run: async (o) => { recSeq.push(o.playbook); return makeSeg(o.playbook === 'sustain' && recSeq.length === 1 ? { status: 'blocked', reason: 'paused_by_reflex' } : o.playbook === 'sustain' ? { status: 'ok', confirmed: 1, remaining: 0 } : { status: 'ok', confirmed: { coal: 2 }, remaining: 0 }); },
  });
  assert.deepEqual([recPause.state, recSeq], ['ok', ['sustain', 'sustain', 'gather']]);
  assert.equal((await runMission('gather', { item: 'coal', net_gain: 2 }, { body: makeBody({ food: 8, inventory: { bread: 2 }, toolSnapshot: { food: { safeCount: 2 } } }), run: async () => makeSeg(null, { state: 'error', error: { code: E.NO_PATH, message: 'blocked' }, effects: 'none' }) })).error.code, E.NO_PATH);

  const altCalls = [];
  const altRes = await runMission('gather', { item: 'coal', net_gain: 2 }, {
    body: makeBody({ food: 8, emptySlots: 0, inventory: { bread: 2 }, toolSnapshot: { food: { safeCount: 2 } } }), policy: { allowAutoDrop: true },
    run: async (o) => (altCalls.push(o.playbook), makeSeg({ status: 'failed', reason: o.playbook === 'sustain' ? 'food_failed' : 'room_failed' }, { effects: 'none' })),
  });
  assert.deepEqual([altCalls, altRes.returned.reason], [['sustain', 'transfer'], 'room_failed']);

  const skipSegs = [], bSkip = new FakeBodyAdapter({ inventory: { bread: 4, iron_pickaxe: 1 }, position: pt(0) }), oSkip = bSkip.snapshot.bind(bSkip);
  bSkip.snapshot = () => ({ ...oSkip(), health: 10, food: 18, emptySlots: 10 });
  const rigSkip = await makePlanRig(t, { body: bSkip, runner: { start: (o) => (skipSegs.push(o.playbook), { done: Promise.resolve(makeSeg({ status: 'ok', confirmed: { coal: 2 }, remaining: 0 })), stop() {} }) } });
  assert.deepEqual([(await rigSkip.core.call('run_script', { playbook: 'gather', params: { item: 'coal', net_gain: 2 }, request_id: 'b1-skip' })).state, skipSegs], ['ok', ['gather']]);

  const calls3 = [];
  let bagOk = false, toolOk = false;
  const b3 = new FakeBodyAdapter({ inventory: { bread: 3 }, position: pt(0) }), o3 = b3.snapshot.bind(b3);
  b3.snapshot = () => ({ ...o3(), health: 20, food: calls3.includes('sustain:food') ? 20 : 8, emptySlots: bagOk ? 6 : 1 });
  const rig3 = await makePlanRig(t, {
    body: b3,
    runner: {
      start: (o) => {
        calls3.push(o.playbook === 'sustain' ? `sustain:${o.params.needs.join(',')}` : o.playbook);
        const ret = o.playbook === 'sustain' && o.params.needs.includes('food') ? { status: 'ok', food: 20 }
          : o.playbook === 'transfer' ? ((bagOk = true), { status: 'ok', emptySlots: 6 })
          : o.playbook === 'sustain' ? ((toolOk = true), { status: 'ok', crafted: 'iron_pickaxe' })
          : !bagOk ? { status: 'escalate', reason: 'inventory_full', remaining: 1 }
          : !toolOk ? { status: 'escalate', reason: 'needs_tool', needed_tool: 'iron_pickaxe', remaining: 1 }
          : { status: 'ok', confirmed: { iron_ore: 1 }, remaining: 0 };
        return { done: Promise.resolve(makeSeg(ret)), stop() {} };
      },
    },
  });
  assert.deepEqual([(await rig3.core.call('run_script', { playbook: 'gather', params: { item: 'iron_ore', net_gain: 1 }, request_id: 'b1-3' })).state, calls3], ['ok', ['sustain:food', 'gather', 'transfer', 'gather', 'sustain:tool', 'gather']]);
});

test('triage truth, action-ledger separation, objective-specific units & deduplication on CONFIRMED and PARTIAL', async () => {
  const partialOk = await runMission('gather', { item: 'coal', net_gain: 6 }, {
    run: async () => makeSeg({ status: 'ok', confirmed: { coal: 6 }, remaining: 0 }, { effects: FX.PARTIAL, progress: { confirmed: { coal: 6 }, remaining: 0, first_blocker: { id: 'mc.move', status: 'blocked', reason: 'no_path' } } }),
  });
  assert.deepEqual([partialOk.state, partialOk.effects, partialOk.returned.confirmed, partialOk.progress?.first_blocker], ['ok', FX.CONFIRMED, { coal: 6 }, undefined]);

  const recSeq = [];
  const partialRec = await runMission('gather', { item: 'diamond_ore', net_gain: 4 }, {
    run: async (o) => {
      recSeq.push(o.playbook);
      return o.playbook === 'gather' && recSeq.length === 1 ? makeSeg({ status: 'escalate', reason: 'needs_tool', toolItem: 'iron_pickaxe', minToolTier: 3, remaining: 4 }, { effects: 'none' })
        : o.playbook === 'sustain' ? makeSeg({ status: 'ok', confirmed: 1, remaining: 0 }, { effects: FX.PARTIAL })
        : makeSeg({ status: 'ok', confirmed: { diamond: 4 }, remaining: 0 });
    },
  });
  assert.deepEqual([partialRec.state, partialRec.effects, recSeq], ['ok', FX.CONFIRMED, ['gather', 'sustain', 'gather']]);

  for (const bad of [{ status: 'ok' }, { status: 'ok', remaining: 0, confirmed: 0 }, { status: 'ok', confirmed: { coal: 2 }, remaining: 4 }, { status: 'ok', confirmed: { coal: 1 }, remaining: 0 }]) {
    assert.equal((await runMission('gather', { item: 'coal', net_gain: 6 }, { run: async () => makeSeg(bad, { effects: FX.PARTIAL }) })).returned.reason, 'partial_unresolved');
  }
  for (const seg of [makeSeg({ status: 'ok', confirmed: { coal: 6 }, remaining: 0 }, { effects: FX.UNKNOWN }), makeSeg({ status: 'ok', confirmed: { coal: 6 }, remaining: 0, unconfirmed: [pt(1)] }, { effects: FX.PARTIAL })]) {
    const r = await runMission('gather', { item: 'coal', net_gain: 6 }, { run: async () => seg });
    assert.equal(r.returned.status, 'escalate');
    if (seg.effects === FX.UNKNOWN) assert.equal(r.effects, FX.UNKNOWN);
  }
  assert.equal((await runMission('place', { block: 'cobblestone', cells: [pt(1, 64, 1)] }, { run: async () => makeSeg({ status: 'ok', playbook: 'place', confirmed: 3, remaining: 0 }, { effects: FX.PARTIAL }) })).returned.confirmed, 3);

  for (const [pb, params, ret, prog, expSt, expConf] of [
    ['gather', { item: 'coal', net_gain: 6 }, { status: 'ok', confirmed: { coal: 1 }, remaining: 0 }, { confirmed: { broken: 5, obtained: 1 }, remaining: 0 }, 'escalate', { coal: 1 }],
    ['gather', { item: 'coal', net_gain: 6 }, { status: 'ok', confirmed: { coal: 6 }, remaining: 0 }, { confirmed: { broken: 12, obtained: 6 }, remaining: 0 }, 'ok', { coal: 6 }],
    ['gather', { item: 'coal', net_gain: 6 }, { status: 'ok', remaining: 0 }, { confirmed: { broken: 6 }, remaining: 0 }, 'escalate', {}],
    ['gather', { item: 'coal', net_gain: 6 }, { status: 'ok', remaining: 0 }, { confirmed: { broken: 5, obtained: 2 }, remaining: 0 }, 'escalate', { obtained: 2 }],
    ['produce', { item: 'torch', count: 4 }, { status: 'ok', remaining: 0 }, { confirmed: { opened: 2, placed: 1, crafted: 4 }, remaining: 0 }, 'ok', { crafted: 4 }],
    ['transfer', { mode: 'stash', items: [{ item: 'coal', count: 4 }] }, { status: 'ok', remaining: 0 }, { confirmed: { opened: 3, broken: 1 }, remaining: 0 }, 'escalate', {}],
  ]) {
    const r = await runMission(pb, params, { run: async () => makeSeg(ret, { effects: FX.PARTIAL, progress: prog }) });
    assert.deepEqual([r.returned.status, r.returned.confirmed], [expSt, expConf]);
  }

  const unitCases = [
    ['gather', { item: 'coal', net_gain: 6 }, { status: 'ok', confirmed: { broken: 6 }, remaining: 0 }, null, 'escalate', {}],
    ['gather', { item: 'coal', net_gain: 6 }, { status: 'ok', remaining: 0 }, { confirmed: { broken: 6 }, remaining: 0 }, 'escalate', {}],
    ['gather', { item: 'coal', net_gain: 6 }, { status: 'ok', confirmed: { coal: 1, cobblestone: 5 }, remaining: 0 }, null, 'escalate', { coal: 1 }],
    ['produce', { item: 'iron_ingot', count: 4 }, { status: 'ok', confirmed: { raw_iron: 4 }, remaining: 0 }, null, 'escalate', {}],
    ['transfer', { mode: 'fetch', items: [{ item: 'iron_ingot', count: 4 }] }, { status: 'ok', confirmed: { coal: 4 }, remaining: 0 }, null, 'escalate', {}],
    ['gather', { item: 'coal', net_gain: 6 }, { status: 'ok', confirmed: { coal: 6, cobblestone: 5 }, remaining: 0 }, null, 'ok', { coal: 6 }],
    ['gather', { item: 'iron_ore', net_gain: 4 }, { status: 'ok', confirmed: { raw_iron: 4 }, remaining: 0 }, null, 'ok', { raw_iron: 4 }],
    ['gather', { item: 'coal', count: 4 }, { status: 'ok', confirmed: { coal: 3, obtained: 3 }, remaining: 0 }, null, 'escalate', { coal: 3 }],
    ['gather', { item: 'coal', count: 3 }, { status: 'ok', confirmed: { coal: 3, obtained: 3 }, remaining: 0 }, null, 'ok', { coal: 3 }],
    ['produce', { item: 'torch', count: 4 }, { status: 'ok', confirmed: { obtained: 3, crafted: 3 }, remaining: 0 }, null, 'escalate', { obtained: 3 }],
    ['produce', { item: 'torch', count: 3 }, { status: 'ok', confirmed: { confirmed: 3, crafted: 3 }, remaining: 0 }, null, 'ok', { confirmed: 3 }],
    ['gather', { item: 'coal', net_gain: 4 }, { status: 'ok', confirmed: { broken: 6 }, reason: 'already_satisfied', remaining: 0 }, null, 'escalate', {}],
    ['produce', { item: 'torch', count: 4 }, { status: 'ok', confirmed: { broken: 6 }, reason: 'already_satisfied', remaining: 0 }, null, 'escalate', {}],
    ['transfer', { mode: 'fetch', items: [{ item: 'coal', count: 4 }] }, { status: 'ok', confirmed: { broken: 6 }, reason: 'already_satisfied', remaining: 0 }, null, 'escalate', {}],
    ['place', { block: 'cobblestone', mode: 'repair', cells: [pt(1, 64, 1)] }, { status: 'ok', playbook: 'place', confirmed: 0, reason: 'already_satisfied', remaining: 0 }, null, 'ok', 0],
    ['gather', { item: 'coal', target: 8 }, { status: 'ok', confirmed: { broken: 6 }, reason: 'already_satisfied', remaining: 0, checkpoint: { initialCount: 8, target: 8 } }, null, 'ok', {}],
    ['transfer', { mode: 'make_room', minEmptySlots: 4 }, { status: 'ok', confirmed: { placed: 2, broken: 4 }, reason: 'already_satisfied', remaining: 0, checkpoint: { freeSlots: 4 } }, null, 'ok', {}],
  ];
  for (const effects of [FX.CONFIRMED, FX.PARTIAL]) {
    for (const [pb, params, ret, prog, expSt, expConf] of unitCases) {
      const r = await runMission(pb, params, { run: async () => makeSeg(ret, { effects, ...(prog ? { progress: prog } : {}) }) });
      assert.deepEqual([r.returned.status, r.returned.confirmed], [expSt, expConf], `${pb} ${effects}`);
    }
  }

  assert.equal((await runMission('produce', { item: 'charcoal', count: 4 }, { run: async () => makeSeg({ status: 'ok', confirmed: { coal: 4 }, remaining: 0 }) })).returned.status, 'escalate');
  assert.equal((await runMission('tend', { target: 'wheat', limit: 4 }, { run: async () => makeSeg({ status: 'ok', confirmed: 4, harvested: 4, replanted: 4, remaining: 2 }) })).returned.status, 'ok');

  const mDup = await runMission('gather', { item: 'coal', net_gain: 6 }, { seq: [makeSeg({ status: 'partial', reason: 'paused_by_reflex', confirmed: { coal: 2, obtained: 2 }, remaining: 4 }, { effects: FX.PARTIAL }), makeSeg({ status: 'ok', confirmed: { coal: 1, obtained: 1 }, remaining: 0 })] });
  assert.deepEqual([mDup.returned.status, mDup.returned.confirmed], ['escalate', { coal: 3 }]);
  const mMix = await runMission('gather', { item: 'coal', net_gain: 6 }, { seq: [makeSeg({ status: 'partial', reason: 'paused_by_reflex', remaining: 4 }, { effects: FX.PARTIAL, progress: { confirmed: { broken: 3, obtained: 2 }, remaining: 4 } }), makeSeg({ status: 'ok', confirmed: { coal: 4, obtained: 4 }, remaining: 0 })] });
  assert.deepEqual([mMix.returned.status, mMix.returned.confirmed], ['ok', { obtained: 2, coal: 4 }]);
});

test('per-item transfer accounting, real transfer.run E2E, harvest catalog mapping, and harvest product credit', async () => {
  for (const items of [[{ item: 'coal', count: 2 }, { item: 'iron_ingot', count: 4 }], { coal: 2, iron_ingot: 4 }]) {
    for (const effects of [FX.CONFIRMED, FX.PARTIAL]) {
      assert.equal((await runMission('transfer', { mode: 'fetch', items }, { run: async () => makeSeg({ status: 'ok', confirmed: { coal: 6 }, remaining: 0 }, { effects }) })).returned.status, 'escalate');
      assert.deepEqual((await runMission('transfer', { mode: 'fetch', items }, { run: async () => makeSeg({ status: 'ok', confirmed: { coal: 2, iron_ingot: 4 }, remaining: 0 }, { effects }) })).returned.confirmed, { coal: 2, iron_ingot: 4 });
    }
  }
  for (const [s1, s2] of [[{ obtained: 2 }, { iron_ingot: 4 }], [{ iron_ingot: 4 }, { obtained: 2 }]]) {
    const r = await runMission('transfer', { mode: 'fetch', items: [{ item: 'iron_ingot', count: 6 }] }, { seq: [makeSeg({ status: 'partial', reason: 'paused_by_reflex', confirmed: s1, remaining: 2 }, { effects: FX.PARTIAL }), makeSeg({ status: 'ok', confirmed: s2, remaining: 0 })] });
    assert.deepEqual([r.returned.status, r.returned.confirmed], ['escalate', { ...s1, ...s2 }]);
  }
  const netFb = await runMission('gather', { item: 'coal', net_gain: 6 }, { seq: [makeSeg({ status: 'partial', reason: 'paused_by_reflex', confirmed: { obtained: 2 } }, { effects: FX.PARTIAL }), makeSeg({ status: 'escalate', reason: 'target_exhausted', confirmed: { coal: 2 } })] });
  assert.deepEqual([netFb.returned.confirmed, netFb.returned.remaining], [{ obtained: 2, coal: 2 }, 2]);

  for (const [mode, initC, initP] of [
    ['fetch', [{ slot: 0, name: 'coal', count: 10, maxStackSize: 64 }, { slot: 1, name: 'iron_ingot', count: 8, maxStackSize: 64 }], []],
    ['stash', [], [{ slot: 9, name: 'coal', count: 5, maxStackSize: 64 }, { slot: 10, name: 'iron_ingot', count: 6, maxStackSize: 64 }]],
  ]) {
    const cS = initC.map((s) => ({ ...s })), pS = initP.map((s) => ({ ...s }));
    const snap = () => { const inv = {}; for (const s of pS) if (s.count > 0) inv[s.name] = (inv[s.name] ?? 0) + s.count; return { pos: pt(0), health: 20, food: 20, inventory: inv, emptySlots: Math.max(0, 36 - pS.filter((s) => s.count > 0).length) }; };
    const bkt = (i) => (i < 27 ? { arr: cS, key: i } : { arr: pS, key: i - 18 });
    const mc = {
      observe: async ({ what }) => what === 'state' ? snap() : what === 'containers' ? { containers: [] } : { id: 201, type: 'generic_9x3', isPlayerInventory: false, inventoryStart: 27, windowGeneration: 1, containerSlots: cS.filter((s) => s.count > 0).map((s) => ({ ...s })), playerSlots: pS.filter((s) => s.count > 0).map((s) => ({ ...s })) },
      find: async () => [{ block: 'chest', pos: pt(1), distance: 1 }],
      use: async () => ({ status: 'ok', window: { id: 201, generation: 1 }, effects: FX.CONFIRMED }),
      window: async (a) => {
        if (a.action === 'close') return { status: 'ok', effects: FX.CONFIRMED };
        const sB = bkt(a.from), dB = bkt(a.to), src = sB.arr.find((s) => s.slot === sB.key);
        if (!src || src.count < a.count) return { status: 'failed', reason: 'source_empty', effects: FX.CONFIRMED };
        const beforeSrc = { ...src }; src.count -= a.count;
        let dst = dB.arr.find((s) => s.slot === dB.key); const beforeDst = dst ? { ...dst } : null;
        if (dst) dst.count += a.count; else { dst = { slot: dB.key, name: src.name, count: a.count, maxStackSize: 64 }; dB.arr.push(dst); }
        return { status: 'ok', count: a.count, effects: FX.CONFIRMED, changedSlots: [{ slot: a.from, before: beforeSrc, after: src.count > 0 ? { ...src } : null }, { slot: a.to, before: beforeDst, after: { ...dst } }] };
      },
    };
    const r = await makeSup({ body: { snapshot: snap, toolSnapshot: () => ({}) }, run: async (o) => makeSeg(await PLAYBOOK_MODULES.transfer.run(o.params, { mc, helpers: createHelpers(mc), budget: { nearLimit: () => false } })) })
      .start({ playbook: 'transfer', params: { mode, items: [{ item: 'coal', count: 2 }, { item: 'iron_ingot', count: 4 }] } }, { dispatch: noopDispatch }).done;
    assert.deepEqual([r.state, r.returned.confirmed, r.returned.confirmedByItem], ['ok', 6, { coal: 2, iron_ingot: 4 }]);
  }

  const two = { mode: 'fetch', items: [{ item: 'coal', count: 2 }, { item: 'iron_ingot', count: 4 }] };
  for (const bad of [{ confirmed: 6, confirmedByItem: { coal: 6 } }, { confirmed: 6 }, { confirmed: 6, confirmedByItem: { broken: 6 } }, { confirmed: 6, confirmedByItem: {} }]) {
    assert.equal((await runMission('transfer', two, { run: async () => makeSeg({ status: 'ok', playbook: 'transfer', remaining: 0, ...bad }) })).returned.reason, 'incomplete_objective');
  }
  const san = await runMission('transfer', two, { run: async () => makeSeg({ status: 'ok', playbook: 'transfer', confirmed: 16, confirmedByItem: { coal: 2, iron_ingot: 4, dirt: 10, broken: 5 }, remaining: 0 }) });
  assert.deepEqual([san.returned.confirmed, san.returned.confirmedByItem], [{ coal: 2, iron_ingot: 4 }, { coal: 2, iron_ingot: 4 }]);
  const multiX = await runMission('transfer', two, { seq: [makeSeg({ status: 'partial', reason: 'paused_by_reflex', confirmed: 2, confirmedByItem: { coal: 2 }, remaining: 4 }, { effects: FX.PARTIAL }), makeSeg({ status: 'ok', playbook: 'transfer', confirmed: 4, confirmedByItem: { iron_ingot: 4 }, remaining: 0 })] });
  assert.deepEqual(multiX.returned.confirmedByItem, { coal: 2, iron_ingot: 4 });

  for (const target of ['raw_iron', 'iron_ore', 'iron']) {
    for (const bad of ['iron_nugget', 'iron_ingot']) assert.equal((await runMission('gather', { item: target, net_gain: 4 }, { run: async () => makeSeg({ status: 'ok', confirmed: { [bad]: 4 }, remaining: 0 }) })).returned.status, 'escalate');
    assert.deepEqual((await runMission('gather', { item: target, net_gain: 4 }, { run: async () => makeSeg({ status: 'ok', confirmed: { raw_iron: 4 }, remaining: 0 }) })).returned.confirmed, { raw_iron: 4 });
  }
  assert.deepEqual((await runMission('gather', { block: 'stone', net_gain: 4 }, { run: async () => makeSeg({ status: 'ok', confirmed: { cobblestone: 4 }, remaining: 0 }) })).returned.confirmed, { cobblestone: 4 });
  assert.deepEqual((await runMission('gather', { block: 'nether_gold_ore', net_gain: 4 }, { run: async () => makeSeg({ status: 'ok', confirmed: { gold_nugget: 4 }, remaining: 0 }) })).returned.confirmed, { gold_nugget: 4 });

  const grassSrc = { blocks: ['grass'], net_gain: 1 }, seedP = { item: 'wheat_seeds', ...grassSrc };
  assert.equal((await runMission('gather', seedP, { run: async () => makeSeg({ status: 'ok', confirmed: 1, confirmedByItem: { grass: 1 }, remaining: 0 }) })).returned.reason, 'incomplete_objective');
  assert.equal((await runMission('gather', seedP, { run: async () => makeSeg({ status: 'ok', confirmed: 1, remaining: 0 }, { progress: { confirmed: { grass: 1 } } }) })).returned.reason, 'incomplete_objective');
  assert.deepEqual((await runMission('gather', seedP, { run: async () => makeSeg({ status: 'ok', confirmedByItem: { wheat_seeds: 1 }, remaining: 0 }) })).returned.confirmedByItem, { wheat_seeds: 1 });
  assert.equal((await runMission('gather', grassSrc, { run: async () => makeSeg({ status: 'ok', confirmedByItem: { wheat_seeds: 1 }, remaining: 0 }) })).returned.status, 'ok');
  assert.equal((await runMission('gather', grassSrc, { run: async () => makeSeg({ status: 'ok', confirmedByItem: { grass: 1 }, remaining: 0 }) })).returned.status, 'escalate');
});

test('host-verified checkpoint continuation, zero-progress loop, stderr compaction, failedClusters/stall deferral & V7.1 #11', async (t) => {
  let step = 0, digs = 0;
  const body = makeBody({ pos: pt(0), inventory: {}, sectionRev: 1 });
  const cpRes = await runMission('gather', { item: 'coal', net_gain: 4 }, {
    body,
    run: async (o) => {
      if (++step === 1) {
        await o.dispatch('mc.move', { to: pt(6), route: 'safe' }); body.state.pos = pt(10);
        await o.dispatch('mc.dig', { pos: pt(11), collect: true }); body.state.inventory = { coal: 2 };
        return makeSeg({ status: 'checkpoint', reason: 'budget_slice', confirmed: { coal: 2 }, remaining: 2 }, { effects: FX.PARTIAL, stderr: '{"id":"mc.move","status":"blocked","reason":"no_path","effects":"partial"}', phases: { fork_to_ready_ms: 10, first_rpc_ms: 5, prewarm_outcome: 'hit', action_gaps_ms: [4] } });
      }
      await o.dispatch('mc.dig', { pos: pt(12), collect: true }); body.state.inventory = { coal: 4 };
      return makeSeg({ status: 'ok', confirmed: { coal: 2 }, remaining: 0 }, { phases: { action_gaps_ms: [6] } });
    },
  }, { dispatch: async (cap) => cap === 'mc.move' ? { status: 'blocked', reached: false, reason: 'no_path', effects: FX.PARTIAL, pos: pt(6) } : (digs++, { status: 'ok', broken: true, obtained: 2, effects: FX.CONFIRMED }) });
  assert.deepEqual([step, digs, cpRes.effects, cpRes.compactEligible, cpRes.phases.action_gaps_ms], [2, 2, FX.CONFIRMED, true, [4, 6]]);

  assert.equal((await runMission('gather', { item: 'coal', net_gain: 4 }, { run: async () => makeSeg({ status: 'checkpoint', reason: 'budget_slice', remaining: 0 }, { effects: FX.PARTIAL }) })).returned.reason, 'partial_unresolved');
  let loopN = 0;
  const loopR = await runMission('gather', { item: 'coal', net_gain: 4 }, { maxSegments: 8, body: makeBody({ pos: pt(5, 64, 5), sectionRev: 7 }), run: async () => (loopN++, makeSeg({ status: 'checkpoint', reason: 'budget_slice', confirmed: 0, remaining: 4 })) });
  assert.ok(loopN <= 2 && loopR.returned.reason === 'zero_progress_loop');

  const noisy = Array.from({ length: 12 }, (_, i) => JSON.stringify({ id: 'mc.move', near: pt(i), status: 'blocked', reason: 'no_path', effects: FX.PARTIAL })).join('\n');
  const comp = await runMission('gather', { item: 'coal', net_gain: 4 }, { run: async () => makeSeg({ status: 'ok', confirmed: { coal: 4 }, remaining: 0 }, { effects: FX.PARTIAL, stderr: noisy, compactEligible: false }) });
  assert.deepEqual([comp.compactEligible, comp.stderr.split('\n').filter(Boolean).length, comp.progress?.diagnostic_reasons], [true, 1, { 'mc.move:no_path': 12 }]);

  const runner = new ScriptRunner({ wallMs: 5000, overrideDir: makeTempDir(t, 'gemini-ovo-fold-') });
  t.after(() => runner.close());
  const disp = (_id, a) => a.entityId === 100 && a.route === 'safe' ? { status: 'blocked', reached: false, reason: 'no_path', effects: FX.PARTIAL } : { status: 'ok', reached: true, effects: FX.CONFIRMED };
  assert.equal((await runner.run(`await mc.move({entityId:100,route:'safe'}); await mc.move({entityId:200,route:'safe'});`, disp)).progress?.recovered_blocked, undefined);
  const same = await runner.run(`await mc.move({entityId:100,route:'safe'}); await mc.move({entityId:200,route:'safe'}); await mc.move({entityId:100,route:'wilderness'});`, disp);
  assert.deepEqual([same.effects, same.compactEligible, same.progress?.recovered_blocked], [FX.CONFIRMED, true, { 'mc.move:no_path': 1 }]);

  const store = new MemoryStore({ dir: makeTempDir(t, 'gemini-ovo-v71-') });
  await store.load({ worldKey: 'nether-test', profile: 'local' });
  const nBody = makeBody({ epoch: 7, sectionRev: 42, dimension: 'the_nether', pos: pt(10, 64, 10) });
  const v71Sup = makeSup({ body: nBody, getMemoryStore: () => store, getWorldKey: () => 'nether-test', stallThreshold: 2, maxSegments: 2, run: async () => makeSeg({ status: 'partial', playbook: 'gather', reason: 'unreachable_cluster', remaining: 4, confirmed: { obtained: 0 }, bookState: { failedClusters: ['12,64,-8'] } }) });
  await v71Sup.start({ mode: 'playbook', playbook: 'gather', params: { item: 'quartz', target: 4 } }, { dispatch: noopDispatch }).done;
  assert.deepEqual([v71Sup._getActiveFailedClusters('the_nether'), v71Sup._getActiveFailedClusters('overworld')], [['12,64,-8'], []]);
  assert.ok(Object.values(store.worldGet({ worldKey: 'nether-test' }).stalls ?? {}).some((s) => s.worldRevBucket === 10));

  v71Sup._recordFailedClusters('the_nether', Array.from({ length: 135 }, (_, i) => `c${i}`), 1000, 1000);
  assert.deepEqual([v71Sup._failedClusters.size, v71Sup._getActiveFailedClusters('the_nether', 5000)], [128, []]);
  v71Sup._recordFailedClusters('the_nether', ['keep'], 90_000, 5000);
  nBody.state.epoch = 8;
  assert.deepEqual(v71Sup._getActiveFailedClusters('the_nether', 5100), []);
  await store.flush();

  const mem2 = new MemoryStore({ dir: makeTempDir(t, 'gemini-ovo-b1-stall-') });
  let stallN = 0;
  const sSup = makeSup({ body: makeBody({ inventory: { stick: 2 } }), getMemoryStore: () => mem2, getWorldKey: () => 'local', stallThreshold: 3, run: async () => (stallN++, makeSeg({ status: 'escalate', reason: 'out_of_reach', remaining: 4 }, { effects: 'none' })) });
  const once = () => sSup.start({ playbook: 'gather', params: { item: 'iron_ore', net_gain: 4 } }, { dispatch: noopDispatch }).done;
  assert.deepEqual([(await once()).returned.reason, (await once()).returned.reason], ['out_of_reach', 'out_of_reach']);
  const r3 = await once();
  assert.deepEqual([r3.returned.reason, r3.returned.stall?.count, stallN], ['stall_deferred', 3, 3]);
  const fpA = { playbook: 'gather', params: { item: 'iron_ore', net_gain: 4 }, snapshot: sSup.getBody().snapshot(), worldRev: 1 };
  assert.ok(sSup._checkStallDeferred(fpA));
  sSup._clearStall(fpA);
  assert.equal(sSup._checkStallDeferred(fpA), null);

  const lSup = makeSup({ stallThreshold: 2 });
  const lFp = { playbook: 'gather', params: { item: 'coal' }, snapshot: lSup.getBody().snapshot(), worldRev: 1, reason: 'no_path' };
  lSup._recordStall(lFp); assert.equal(lSup._checkStallDeferred(lFp), null);
  lSup._recordStall(lFp); assert.ok(lSup._checkStallDeferred(lFp)?.stalled);
  lSup._clearStall(lFp); assert.equal(lSup._checkStallDeferred(lFp), null);
});

// ============================================================================
// Part B: PlanRunner (dist/daemon/plan-runner.js)
// ============================================================================

test('PlanRunner: multi-step pipeline, typed anchors (blocks/site/water), and stale reference blocking', async (t) => {
  const { core, body, start, revise, resume, status } = await makePlanRig(t);
  const crop = pt(1), soil = pt(1, 63);
  body.setBlock(crop, 'wheat', { age: 7 }); body.setBlock(soil, 'farmland');

  const rec = await start('farm', [
    { id: 'survey', playbook: 'survey', params: { targets: ['wheat'], props: { age: 7 }, radius: 6, avoidHazards: false, cluster: false } },
    { id: 'approach', playbook: 'travel', params: { near: ref('survey'), range: 3 } },
    { id: 'inspect', inputs: { crop: ref('survey') }, code: `const l=await mc.observe({what:'blocks',positions:[planInputs.crop],includeProps:true}); if(l.blocks[0].properties.age!==7) throw Error('bad');`, expect: { block: 'wheat', pos: ref('survey'), props: { age: 7 } } },
    { id: 'harvest', playbook: 'tend', params: { crop: 'wheat', radius: 6, limit: 1, replant: false }, expect: { block: 'air', pos: crop } },
  ]);
  const view = await status(rec.plan_id);
  assert.deepEqual([rec.plan_state, Object.keys(view.confirmed_outputs), view.confirmed_outputs.survey.anchor], ['completed', ['survey', 'approach', 'inspect', 'harvest'], crop]);

  const site = pt(-1, 63, -1), airAbove = pt(-1, 64, -1), water = pt(2, 63, 0);
  body.setBlock(site, 'dirt'); body.setBlock(airAbove, 'air'); body.setBlock(water, 'water', { level: 0 });
  const fakePlan = { budget: { wallMs: 5000, writeCalls: 10, readCalls: 10, usedWriteCalls: 0, usedReadCalls: 0 }, deadlineMono: null };
  assert.deepEqual(core._observePlaybookAnchor(fakePlan, 'survey', { kind: 'site', site: { anchor: airAbove } })?.value, airAbove);
  assert.deepEqual(core._observePlaybookAnchor(fakePlan, 'place', { mode: 'fluid', waterPos: water })?.value, water);

  const phys = body.execute.bind(body);
  body.execute = (id, a, c) => id === 'mc.use' ? ((body.inventory.wheat_seeds = 0), { status: 'ok', effects: FX.CONFIRMED }) : phys(id, a, c);
  const stale = await start('stale-ref', [readStep('seeds'), { id: 'consume', code: `await mc.use({ via:'held' });`, expect: { block: 'air', pos: pt(1) } }, { id: 'useSeeds', code: `throw Error('must not run');`, inputs: { seed: ref('seeds', 'item') }, expect: { block: 'air', pos: pt(1) } }]);
  assert.deepEqual([stale.plan_state, stale.blocker.reason, stale.blocker.requires_revision], ['needs_attention', 'stale_reference', true]);
  await revise('fix-ref', stale.plan_id, 1, [{ ...readStep('useSeeds'), code: `return { item: 'wheat_seeds', count: 99 };` }]);
  const unv = await resume('verify-host', stale.plan_id, 2);
  assert.deepEqual([unv.plan_state, unv.blocker.reason], ['needs_attention', 'objective_unverified']);
});

test('PlanRunner: append, revise CAS, resume validation (epoch/closed/timeout), and plan pool retention', async (t) => {
  const { core, body, start, append, revise, resume, status, stop } = await makePlanRig(t);
  await assert.rejects(status('missing-plan-id'), { code: E.BAD_ARGUMENT });

  const entered = Promise.withResolvers(), settle = Promise.withResolvers();
  t.after(() => settle.resolve());
  body.execute = async () => { entered.resolve(); await settle.promise; return { status: 'ok', effects: FX.CONFIRMED }; };
  const activeRun = start('active-cas', [{ ...readStep('first'), code: `await mc.use({ via:'held' });` }, readStep('orig')]);
  await entered.promise;
  const { plan } = core.active;

  assert.equal((await revise('rev-1', plan.id, 1, [readStep('replaced')])).plan_rev, 2);
  const app3 = await append('app-1', plan.id, 2, [readStep('appended')]);
  assert.deepEqual([app3.plan_rev, app3.total_steps], [3, 3]);
  await assert.rejects(revise('stale-rev', plan.id, 1, [readStep('bad')]), { code: E.REQUEST_CONFLICT });
  await assert.rejects(resume('not-paused', plan.id, 3), { code: E.BAD_ARGUMENT });
  settle.resolve();
  assert.equal((await activeRun).plan_state, 'completed');
  assert.deepEqual(Object.keys((await status(plan.id)).confirmed_outputs), ['first', 'replaced', 'appended']);
  await assert.rejects(append('closed-plan', plan.id, 3, [readStep('late')]), { code: E.BAD_ARGUMENT });

  body.execute = async () => ({ status: 'ok', effects: FX.CONFIRMED });
  const paused = await start('epoch-check', [readStep('unmet', { item: 'diamond', min: 1 })]);
  const origEpoch = core.epoch;
  core.epoch = origEpoch + 1;
  await assert.rejects(resume('stale-epoch', paused.plan_id, 1), { code: E.EPOCH_STALE });
  core.epoch = origEpoch;
  core.plans.get(paused.plan_id).deadlineMono = performance.now() - 1;
  await assert.rejects(resume('expired-plan', paused.plan_id, 1), { code: E.TIMEOUT });
  assert.equal((await status(paused.plan_id)).remaining_budget.wall_ms, 0);
  await stop(paused.plan_id);

  const ids = [];
  for (let i = 0; i < LIMITS.SCRIPT_PIPELINE_MAX_PLANS; i++) ids.push((await start(`hold-${i}`, [readStep('need', { item: 'diamond', min: 1 })])).plan_id);
  await assert.rejects(start('overflow', [readStep('x')]), { code: E.LIMIT_EXCEEDED });
  await stop(ids[0]);
  assert.equal((await start('retires-cancelled', [readStep('ok-now')])).plan_state, 'completed');
});

test('PlanRunner: combat/reflex pause, unknown fencing, owner_hold, shared budget, stockGoal, stall deferral & cancel', async (t) => {
  const { core, body, start, revise, resume, status, stop } = await makePlanRig(t);

  let tries = 0;
  body.execute = async (_cap, _args, ctx) => {
    if (ctx.isReflex) { body.inventory.wheat_seeds = 0; return { status: 'ok', effects: FX.CONFIRMED }; }
    tries++;
    const aborted = new Promise((r) => ctx.signal.addEventListener('abort', r, { once: true }));
    void core.runReflex({ id: 'mc.use', args: { via: 'held' }, tier: AUTONOMY_TIERS.BODY_MAINTENANCE, epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration, urgent: true });
    await aborted;
    return { status: 'blocked', reason: 'aborted', dispatch: 'notSent', effects: FX.CONFIRMED };
  };
  const rStale = await start('reflex-stale', [readStep('stock'), { id: 'plant', inputs: { seed: ref('stock', 'item') }, expect: { block: 'air', pos: pt(1) }, code: `await mc.use({via:'held'}); await mc.use({via:'held'});` }]);
  assert.deepEqual([tries, rStale.plan_state, rStale.blocker.reason], [1, 'needs_attention', 'stale_reference']);

  body.inventory.wheat_seeds = 2;
  let iw = 0;
  body.execute = (cap) => cap !== 'mc.use' ? { status: 'ok', effects: FX.CONFIRMED } : ++iw === 1 ? ((body.setBlock(pt(1), 'dirt')), { dispatch: 'sent', effects: FX.CONFIRMED, status: 'ok' }) : { reason: 'paused_by_reflex', dispatch: 'notSent', effects: FX.CONFIRMED, status: 'blocked' };
  assert.equal((await start('inline-expect', [{ id: 'work', code: `await mc.use({via:'held'}); const r=await mc.use({via:'held'}); if(r.reason==='paused_by_reflex') return r;`, expect: { block: 'dirt', pos: pt(1) } }, readStep('tail')])).plan_state, 'completed');

  body.execute = () => ({ status: 'unconfirmed', effects: FX.UNKNOWN, dispatch: 'sent' });
  const unk = await start('unk-fence', [{ ...readStep('work'), code: `await mc.use({ via:'held' });` }, readStep('next')]);
  assert.deepEqual([unk.effects, unk.blocker.requires_revision], [FX.UNKNOWN, true]);
  await assert.rejects(resume('no-rev', unk.plan_id, 1), { code: E.BAD_ARGUMENT });
  await assert.rejects(revise('empty-tail', unk.plan_id, 1, []), { code: E.BAD_ARGUMENT });
  await revise('add-rec', unk.plan_id, 1, [readStep('recover')]);
  assert.deepEqual([(await resume('run-rec', unk.plan_id, 2)).plan_state, (await status(unk.plan_id)).effects], ['completed', FX.UNKNOWN]);

  const entered = Promise.withResolvers(), holdGate = Promise.withResolvers();
  t.after(() => holdGate.resolve());
  body.execute = async (cap) => { if (cap !== 'mc.use') return { status: 'ok', effects: FX.CONFIRMED }; entered.resolve(); await holdGate.promise; body.setBlock(pt(2), 'wheat'); return { status: 'ok', effects: FX.CONFIRMED }; };
  const ownerJob = start('owner-flow', [{ id: 'first', code: `await mc.use({ via:'held' }); await mc.use({ via:'held' });`, expect: { block: 'wheat', pos: pt(2) } }, readStep('tail')]);
  await entered.promise;
  const { plan: oPlan, done: oDone } = core.active;
  const afterSeq = core.events.seq;
  body.playerChat('Alex', '先别弄这批，去整理一下箱子');
  const [query] = (await core.call('get_events', { after: afterSeq, wait_s: 0, wait_mode: 'attention' })).events;
  await core.call('say', { text: '知道了。', reply_to: query.seq, request_id: 'ack-owner' });
  holdGate.resolve();
  await ownerJob;
  assert.deepEqual([(await oDone).plan_state, (await resume('owner-go', oPlan.id, 1)).plan_state, (await stop(oPlan.id)).state], ['owner_hold', 'completed', 'completed']);

  const qEnt = Promise.withResolvers(), qGate = Promise.withResolvers();
  t.after(() => qGate.resolve());
  body.execute = async () => { qEnt.resolve(); await qGate.promise; return { status: 'ok', effects: FX.CONFIRMED }; };
  const actRun = start('active-cancel', [{ ...readStep('a1'), code: `await mc.use({via:'held'});` }, readStep('a2')]);
  await qEnt.promise;
  const actId = core.active.plan.id;
  const qRun = await start('queued-cancel', [readStep('q1')]);
  assert.deepEqual([qRun.state, (await status(qRun.plan_id)).state], ['queued', 'queued']);
  await stop(qRun.plan_id);
  assert.equal((await stop(actId)).state, 'stopping');
  qGate.resolve();
  await actRun;
  assert.equal((await status(actId)).state, 'cancelled');

  const rig2 = await makePlanRig(t, {
    runner: {
      start(source, rpc, opts) {
        const dispatch = source.dispatch ?? rpc;
        const done = Promise.resolve().then(async () => {
          if (source.playbook === 'gather') { rig2.body.inventory.dirt = (rig2.body.inventory.dirt ?? 0) + 1; const r = await dispatch('mc.move', { to: pt(1) }); return makeSeg({ status: 'ok', remaining: 0, confirmedByItem: { dirt: 99 } }, { effects: r.effects }); }
          if (source.playbook === 'transfer') { const r = await dispatch('mc.window', { action: 'move', from: 0, to: 27, count: 2, windowId: 1 }); return makeSeg({ status: 'ok', remaining: 0, confirmed: 2 }, { effects: r.effects }); }
          if (source.playbook === 'survey') { for (let i = 0; i < LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS - 1; i++) await dispatch('mc.control', {}); return makeSeg({ status: 'ok', kind: 'blocks', count: 0, candidates: [] }); }
          if (source === 'two-writes') { assert.equal(opts.maxWriteCalls, 1); await dispatch('mc.control', {}); await dispatch('mc.control', {}); }
          if (source.playbook === 'tend') return makeSeg({ status: 'ok', confirmed: 1, remaining: 0 });
          return makeSeg(null);
        });
        return { done, stop: () => done };
      },
    },
  });
  rig2.body.inventory.dirt = 5;
  rig2.body.inspectWindow = () => ({ id: 1, isPlayerInventory: false, inventoryStart: 27, containerSlots: [{ slot: 0, name: 'coal' }], playerSlots: [] });
  rig2.body.execute = (cap) => cap === 'mc.window' ? ((rig2.body.inventory.coal = (rig2.body.inventory.coal ?? 0) + 2), { dispatch: 'sent', effects: FX.CONFIRMED, count: 2 }) : { status: 'ok', dispatch: 'sent', effects: FX.CONFIRMED, edits: { broken: 1, placed: 0 } };

  const stockR = await rig2.start('stock-goals', [
    { id: 'q', playbook: 'gather', params: { quotas: { dirt: 1 }, basis: 'net_gain', maxBreakBudget: 2 } },
    { id: 'sat', playbook: 'gather', params: { item: 'dirt', target: 6 } },
    { id: 'xf', playbook: 'transfer', params: { mode: 'fetch', items: [{ item: 'coal', count: 2 }] } },
  ]);
  assert.deepEqual([stockR.plan_state, (await rig2.status(stockR.plan_id)).confirmed_outputs.xf.confirmed], ['completed', { coal: 2 }]);

  const bud = await rig2.start('shared-budget', [{ id: 's1', playbook: 'survey' }, { ...readStep('s2'), code: 'two-writes' }]);
  assert.deepEqual([bud.error.code, (await rig2.status(bud.plan_id)).remaining_budget.writes], [E.LIMIT_EXCEEDED, 0]);

  let lastTend;
  for (let i = 1; i <= 3; i++) {
    lastTend = await rig2.start(`tend-stall-${i}`, [{ id: 't1', playbook: 'tend', params: { crop: 'wheat' }, expect: { item: 'diamond', min: 1 } }]);
    await rig2.stop(lastTend.plan_id);
  }
  assert.deepEqual([lastTend.blocker.reason, lastTend.blocker.requires_revision], ['stall_deferred', true]);
});

test('MissionSupervisor softYield and stop wake reflex-pause Promise.race waiters immediately without hanging', async () => {
  for (const mode of ['softYield', 'stop']) {
    const pauseDeferred = Promise.withResolvers();
    let pauseCalls = 0;
    const sup = makeSup({
      wallMs: 10_000,
      run: async () => makeSeg({ status: 'ok', remaining: 0, confirmed: { coal: 1 } }),
    });
    const handle = sup.start(
      { playbook: 'gather', params: { item: 'coal', net_gain: 1 } },
      {
        dispatch: async () => ({ status: 'ok', effects: FX.CONFIRMED }),
        waitForResume: () => {
          pauseCalls++;
          return pauseDeferred.promise;
        },
      },
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(pauseCalls >= 1, `expected supervisor to enter reflex pause before ${mode}`);
    const t0 = Date.now();
    handle[mode]({ reason: 'owner_query_yield' });
    let timer;
    const outcome = await Promise.race([
      handle.done.then((res) => ({ kind: 'done', res })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'hung' }), 250);
      }),
    ]);
    clearTimeout(timer);
    pauseDeferred.resolve();
    assert.equal(outcome.kind, 'done', `${mode}() hung waiting on reflex pausePromise`);
    assert.equal(outcome.res.state, 'stopped');
    assert.ok(Date.now() - t0 < 250, `${mode}() did not wake promptly`);
  }
});
