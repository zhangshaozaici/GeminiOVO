import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DaemonCore } from '../../dist/daemon/index.js';
import { MetricsTracker } from '../../dist/daemon/metrics-tracker.js';
import { resolveWorldKey } from '../../dist/daemon/world-key.js';
import { extractHashedSeedHex } from '../../dist/body/protocol/world-fingerprint.js';
import { ChildProcessEngine, ScriptRunner } from '../../dist/runner/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { OwnerRegistry } from '../../dist/policy/index.js';
import { EFFECT_CERTAINTY as FX, ERROR_CODES as E, LIMITS } from '../../dist/contracts/index.js';

function withTempDir(t, prefix = 'gemini-ovo-wave4-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const okStep = (id) => ({ id, code: 'return true;', expect: { item: 'wheat_seeds', min: 1 } });

test('Wave 4.1: PlanRunner 3-tier LRU eviction preserves FX.UNKNOWN, evicts old-epoch & non-unknown paused plans, and status() warns', async (t) => {
  const runner = {
    start() {
      return { done: Promise.resolve({ state: 'error', effects: FX.CONFIRMED, error: { code: 'INTERRUPTED', message: 'pause' } }) };
    },
  };
  const body = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 }, inventory: { wheat_seeds: 2 } });
  const core = new DaemonCore({
    body,
    runner,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    tracePath: null,
    metricsPath: null,
    memoryDir: null,
    ambientChat: false,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const planIds = [];
  for (let i = 0; i < LIMITS.SCRIPT_PIPELINE_MAX_PLANS; i++) {
    const res = await core.call('run_script', {
      request_id: `p-${i}`,
      pipeline: { op: 'start', steps: [okStep(`s-${i}`)], silent: true },
    });
    planIds.push(res.plan_id);
  }
  const stWarn = await core.call('status', {});
  assert.ok(stWarn.retained_paused_plans >= 16, `expected >=16 retained paused plans, got ${stWarn.retained_paused_plans}`);
  assert.ok(stWarn.paused_plan_warning, 'status() must expose paused_plan_warning when retained paused plans reach threshold');

  // Protect planIds[0] as FX.UNKNOWN and mark planIds[1] as old epoch -> planIds[1] (Tier 2) must evict first, never planIds[0].
  const unknownPlan = core.execState.plans.get(planIds[0]);
  unknownPlan.effects = FX.UNKNOWN;
  const stalePlan = core.execState.plans.get(planIds[1]);
  stalePlan.epoch = 0;

  const extra1 = await core.call('run_script', {
    request_id: 'p-extra-1',
    pipeline: { op: 'start', steps: [okStep('s-extra-1')], silent: true },
  });
  assert.ok(extra1.plan_id, 'Tier 2 stale-epoch paused plan should be evicted to admit new pipeline');
  assert.equal(core.execState.plans.has(planIds[1]), false, 'stale-epoch paused plan must be evicted first');
  assert.equal(core.execState.plans.has(planIds[0]), true, 'FX.UNKNOWN paused plan must be preserved');

  // Tier 3: oldest remaining non-FX.UNKNOWN paused plan (planIds[2]) evicts before planIds[0]
  const extra2 = await core.call('run_script', {
    request_id: 'p-extra-2',
    pipeline: { op: 'start', steps: [okStep('s-extra-2')], silent: true },
  });
  assert.ok(extra2.plan_id, 'Tier 3 oldest non-FX.UNKNOWN paused plan should evict');
  assert.equal(core.execState.plans.has(planIds[2]), false, 'oldest non-FX.UNKNOWN paused plan must evict next');
  assert.equal(core.execState.plans.has(planIds[0]), true, 'FX.UNKNOWN paused plan must still be preserved');

  // When ALL 32 slots are FX.UNKNOWN paused plans, adding one more must reject with LIMIT_EXCEEDED
  for (const p of core.execState.plans.values()) p.effects = FX.UNKNOWN;
  await assert.rejects(
    () => core.call('run_script', { request_id: 'p-full', pipeline: { op: 'start', steps: [okStep('s-full')], silent: true } }),
    (err) => err?.code === E.LIMIT_EXCEEDED,
  );
});

test('Wave 4.2a: PlanRunner races waitForHandoff with 120ms budget when worker teardown stalls', async (t) => {
  let launches = 0;
  const runner = {
    waitForHandoff() {
      return new Promise((resolve) => setTimeout(resolve, 900));
    },
    start() {
      launches++;
      return { done: Promise.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: launches }) };
    },
  };
  const body = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 }, inventory: { wheat_seeds: 2 } });
  const core = new DaemonCore({
    body,
    runner,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    tracePath: null,
    metricsPath: null,
    memoryDir: null,
    ambientChat: false,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const t0 = performance.now();
  const res = await core.call('run_script', {
    request_id: 'race-1',
    pipeline: { op: 'start', steps: [okStep('st1'), okStep('st2')], silent: true },
  });
  const elapsed = performance.now() - t0;
  assert.equal(res.state, 'ok');
  assert.equal(launches, 2);
  assert.ok(elapsed < 450, `step handoff race must unblock near 120ms rather than stalling 900ms (elapsed=${Math.round(elapsed)}ms)`);
});

test('Wave 4.2b: worker ready frame carries workerInitMs and MetricsTracker splits prewarm_ready_hit from cold_fork_to_ready_ms', async (t) => {
  const engine = new ChildProcessEngine({ prewarm: true });
  const runner = new ScriptRunner({ engine, wallMs: 5000, idleTimeoutMs: 3000, overrideDir: null });
  t.after(() => runner.close());

  await runner.engine.spare.readyPromise;
  const warmRes = await runner.run('return 42;', () => ({}));
  assert.equal(warmRes.state, 'ok');
  assert.equal(warmRes.phases?.prewarm_outcome, 'ready_hit');

  const coldEngine = new ChildProcessEngine({ prewarm: false });
  const coldRunner = new ScriptRunner({ engine: coldEngine, wallMs: 5000, idleTimeoutMs: 3000, overrideDir: null });
  t.after(() => coldRunner.close());
  const coldRes = await coldRunner.run('return 7;', () => ({}));
  assert.equal(coldRes.state, 'ok');
  assert.ok(typeof coldRes.phases?.worker_init_ms === 'number' && coldRes.phases.worker_init_ms >= 0, 'cold worker ready must report worker_init_ms');

  const metrics = new MetricsTracker();
  metrics.recordRunnerPhases({ prewarm_outcome: 'ready_hit', worker_reused: false, fork_to_ready_ms: 420, worker_init_ms: 190 });
  metrics.recordRunnerPhases({ prewarm_outcome: 'cold', worker_reused: false, fork_to_ready_ms: 350, worker_init_ms: 180 });
  const snap = metrics.snapshot();
  assert.equal(snap.smoothness.phases.cold_fork_to_ready_ms.calls, 1, 'ready_hit must not pollute cold_fork_to_ready_ms');
  assert.equal(snap.smoothness.phases.cold_fork_to_ready_ms.max_ms, 350);
  assert.equal(snap.smoothness.phases.prewarm_ready_hit.calls, 1, 'ready_hit must record in prewarm_ready_hit');
  assert.equal(snap.smoothness.phases.worker_init_ms.calls, 1);
});

test('Wave 4.3: extractHashedSeedHex & resolveWorldKey isolate local.seed-<16hex>, keep legacy local.json untouched, and connect() late-binds world memory', async (t) => {
  assert.equal(extractHashedSeedHex(-1n), 'ffffffffffffffff');
  assert.equal(extractHashedSeedHex({ type: 'i64', value: [0x01020304, 0x05060708] }), '0102030405060708');
  assert.equal(extractHashedSeedHex([0, 0]), null);
  assert.equal(extractHashedSeedHex(0n), null);
  assert.equal(extractHashedSeedHex(null), null);

  assert.equal(resolveWorldKey({ profile: 'local', host: '127.0.0.1', worldSeedHex: '1a2b3c4d5e6f7890' }), 'local.seed-1a2b3c4d5e6f7890');
  assert.equal(resolveWorldKey({ profile: 'local', host: '127.0.0.1', worldSeedHex: null }), 'local');
  assert.equal(resolveWorldKey({ profile: 'local', host: '127.0.0.1', worldKey: 'custom_world', worldSeedHex: '1a2b3c4d5e6f7890' }), 'custom_world');
  assert.equal(resolveWorldKey({ profile: 'srv', host: 'play.example.com', port: 25565, worldSeedHex: '1a2b3c4d5e6f7890' }), 'srv@play.example.com:25565');

  const dir = withTempDir(t);
  const worldsDir = join(dir, 'worlds');
  mkdirSync(worldsDir, { recursive: true });
  const legacyJson = JSON.stringify({
    schemaVersion: 1, worldKey: 'local', updatedAt: 100,
    home: { x: 1, y: 64, z: 1, dimension: 'overworld', updatedAt: 100, source: 'owner' },
    landmarks: {}, containers: {}, notes: [], project: null, stalls: {}, commitments: [], forgottenIds: [],
  });
  const seedWorldKey = 'local.seed-0011223344556677';
  const seedJson = JSON.stringify({
    schemaVersion: 1, worldKey: seedWorldKey, updatedAt: 200,
    home: { x: 99, y: 70, z: 99, dimension: 'overworld', updatedAt: 200, source: 'owner' },
    landmarks: {}, containers: {}, notes: [], project: null, stalls: {}, commitments: [], forgottenIds: [],
  });
  writeFileSync(join(worldsDir, 'local.json'), legacyJson, 'utf8');
  writeFileSync(join(worldsDir, `${seedWorldKey}.json`), seedJson, 'utf8');

  let seedNow = null;
  const baseBody = new FakeBodyAdapter({ position: { x: 99.5, y: 70, z: 99.5 }, inventory: { wheat_seeds: 2 } });
  const body = Object.assign(baseBody, {
    getWorldFingerprint: () => seedNow,
    async waitForSpawn() {
      seedNow = '0011223344556677';
    },
  });
  const core = new DaemonCore({
    body,
    memoryDir: dir,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    tracePath: null,
    metricsPath: null,
    ambientChat: false,
  });
  t.after(() => core.close());
  const st = await core.call('connect', { profile: 'local' });
  assert.equal(core._activeWorldKey(), seedWorldKey);
  const mem = await core.call('memory', { action: 'world_get' });
  assert.equal(mem.worldKey, seedWorldKey);
  assert.deepEqual({ x: st.home?.x, y: st.home?.y, z: st.home?.z }, { x: 99, y: 70, z: 99 }, 'connect() must converge to seed-scoped world memory after login');
  assert.equal(readFileSync(join(worldsDir, 'local.json'), 'utf8'), legacyJson, 'legacy local.json must remain untouched');
});
