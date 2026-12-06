import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ChildProcessEngine,
  ScriptRunner,
} from '../../dist/runner/index.js';
import { loadPlaybookRuntime } from '../../dist/runner/playbook-loader.js';
import {
  ActionArbiter,
  DaemonCore,
  EventLog,
  FlightRecorder,
  MemoryStore,
} from '../../dist/daemon/index.js';
import { isAttentionEvent } from '../../dist/daemon/event-log.js';
import {
  AutonomyStack,
  BodyPort,
  TripMemory,
  createMineflayerDriver,
} from '../../dist/body/index.js';
import { BackoffLedger, MAX_BACKOFF_ENTRIES } from '../../dist/body/autonomy/backoff-ledger.js';
import { DriverReflexObserver, driverReflexObserverMethods } from '../../dist/body/reflex/driver-reflex-observer.js';
import { buildFullCombatKit } from '../../dist/body/combat/defense-adapter.js';
import { TacticalContext } from '../../dist/body/world/tactical-context.js';
import { TerrainView } from '../../dist/body/navigation/terrain.js';
import {
  getAuthoritativeItems,
  isDriverProtectedCell,
  waitForDriverCondition,
} from '../../dist/body/world/driver-helpers.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { EFFECT_CERTAINTY as FX, ERROR_CODES as E, LIMITS } from '../../dist/contracts/index.js';
import {
  formatTraceLine,
  parseLogsArgs,
  parseTraceLines,
  readTraceWithRotated,
} from '../../scripts/logs-inspect.mjs';

function makeTempDir(t, prefix = 'gemini-ovo-batch-c-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// --- C1: Performance & Bounded State ---

test('C1: loadPlaybookRuntime caches settled override dir, invalidates on mtime change, and produces stable preloadHash + sourceURL', async (t) => {
  const dir = makeTempDir(t, 'gemini-ovo-c1-ovr-');
  const surveyPath = join(dir, 'survey.js');
  writeFileSync(
    surveyPath,
    'export const META = { id: "survey" };\nexport async function run() { return { ok: true }; }\n',
    'utf8',
  );
  // Set directory timestamps cleanly past the 50ms racy-clean window so dir stat cache hits deterministically.
  const settledAt = new Date(Date.now() - 5000);
  utimesSync(dir, settledAt, settledAt);

  const rt1 = loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  const rt2 = loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  assert.match(rt1.preloadHash, /^[0-9a-f]{16}$/);
  assert.equal(rt1.preloadHash, rt2.preloadHash);
  assert.deepEqual(rt1.overridesApplied, ['survey']);
  assert.match(rt1.preloadCode, /\/\/# sourceURL=playbook:survey\.js/);

  // Adding a new file while updating dir mtime invalidates scanOverrideDir cache.
  const helpersPath = join(dir, 'helpers.js');
  writeFileSync(helpersPath, 'export const createHelpers = () => ({ tag: "v2" });\n', 'utf8');
  const bumpedAt = new Date(Date.now() - 2000);
  utimesSync(dir, bumpedAt, bumpedAt);

  const rt3 = loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  assert.deepEqual(rt3.overridesApplied, ['helpers', 'survey']);
  assert.notEqual(rt3.preloadHash, rt1.preloadHash);
});

test('C1: ChildProcessEngine deduplicates preloadCode over IPC, pre-warms zero-leak standby ShadowRealm, and deduplicates TacticalFrame by rev', async (t) => {
  const engine = new ChildProcessEngine({ prewarm: true });
  const wireStartFrames = [];
  const wrapSlot = (slot) => {
    const origSlotSend = slot.send.bind(slot);
    slot.send = (wireFrame, onSent) => {
      if (wireFrame?.type === 'start') {
        wireStartFrames.push({
          hasPreloadCode: typeof wireFrame.preloadCode === 'string' && wireFrame.preloadCode.length > 0,
          hasPreloadHash: typeof wireFrame.preloadHash === 'string' && wireFrame.preloadHash.length === 16,
          cachedHashesOnWorker: slot.sentPreloadHashes.size,
          reused: slot.reused,
        });
      }
      return origSlotSend(wireFrame, onSent);
    };
    return slot;
  };
  if (engine.spare) wrapSlot(engine.spare);
  const origFresh = engine.fresh.bind(engine);
  engine.fresh = () => wrapSlot(origFresh());

  let tacRev = 1;
  const replyFrames = [];
  const origStart = engine.start.bind(engine);
  engine.start = (receive) => {
    const h = origStart(receive);
    const origSend = h.send.bind(h);
    h.send = (msg) => {
      if (msg?.type === 'reply') replyFrames.push(msg);
      return origSend(msg);
    };
    return h;
  };

  const runner = new ScriptRunner({ engine, wallMs: 8000, overrideDir: null });
  t.after(() => runner.close());

  const makeTactical = (rev) => ({
    epoch: 1,
    dimension: 'overworld',
    rev,
    pos: { x: 1, y: 64, z: 1 },
    nearbyBlocks: [],
  });
  const invokeStub = () => ({ ok: true });

  // Run 1: sends full preloadCode + mutates globalThis & Array.prototype inside sandbox.
  const run1 = await runner.run(
    {
      includePlaybooks: true,
      getTactical: () => makeTactical(tacRev),
      code: `
        globalThis.__C1_LEAK = 'leaked';
        Array.prototype.__c1Leak = 99;
        const r1 = await mc.observe({});
        const r2 = await mc.observe({});
        return { r1Ok: r1.ok, r2Ok: r2.ok };
      `,
    },
    invokeStub,
  );
  assert.equal(run1.state, 'ok', JSON.stringify(run1.error));
  assert.equal(wireStartFrames[0].hasPreloadCode, true);
  assert.equal(wireStartFrames[0].hasPreloadHash, true);

  // Equal tacRev (1 -> 1) should omit redundant tactical payload on reply frames.
  assert.equal(replyFrames.length, 2);
  assert.equal('tactical' in replyFrames[0], false);
  assert.equal('tactical' in replyFrames[1], false);

  await runner.waitForHandoff();

  // Run 2 (same preloadHash): IPC omits preloadCode; standby ShadowRealm has zero leaked globals/prototypes;
  // bumping tacRev mid-run updates lib.tactical() cleanly while equal rev keeps exact frozen reference.
  const run2 = await runner.run(
    {
      includePlaybooks: true,
      getTactical: () => makeTactical(tacRev),
      code: `
        const leakedGlobal = typeof globalThis.__C1_LEAK;
        const leakedProto = typeof [].__c1Leak;
        const tBefore = lib.tactical();
        await mc.observe({});
        const tSame = lib.tactical();
        return {
          leakedGlobal,
          leakedProto,
          sameRefOnEqualRev: Object.is(tBefore, tSame),
          revBefore: tBefore?.rev,
        };
      `,
    },
    invokeStub,
  );
  assert.equal(run2.state, 'ok', JSON.stringify(run2.error));
  assert.equal(wireStartFrames[1].reused, true);
  assert.equal(wireStartFrames[1].hasPreloadCode, false);
  assert.equal(wireStartFrames[1].hasPreloadHash, true);
  assert.deepEqual(run2.returned, {
    leakedGlobal: 'undefined',
    leakedProto: 'undefined',
    sameRefOnEqualRev: true,
    revBefore: 1,
  });

  // Run 3: bump tacRev -> reply includes updated tactical frame.
  await runner.waitForHandoff();
  replyFrames.length = 0;
  let calls = 0;
  const run3 = await runner.run(
    {
      includePlaybooks: true,
      getTactical: () => makeTactical(tacRev + calls),
      code: `
        const before = lib.tactical()?.rev;
        await mc.observe({});
        const after = lib.tactical()?.rev;
        return { before, after };
      `,
    },
    () => {
      calls++;
      return { ok: true };
    },
  );
  assert.equal(run3.state, 'ok', JSON.stringify(run3.error));
  assert.equal(replyFrames[0].tactical?.rev, 2);
  assert.deepEqual(run3.returned, { before: 1, after: 2 });
});

test('C1: BackoffLedger caps maps at 128, TripMemory caps pendingDoors at 64, and EventLog wakes selectively', async () => {
  const ledger = new BackoffLedger({ epoch: 1, stopLatch: { stopGeneration: 0 } });
  for (let i = 0; i < MAX_BACKOFF_ENTRIES + 25; i++) {
    ledger.recordDropBackoff({ dropId: i, now: 1000 + i });
    ledger.recordVitalExitBackoff(`exit-${i}`, { nextAt: 1000 + i });
    ledger.recordMaintenanceBackoff(`maint-${i}`, { nextAt: 1000 + i });
  }
  assert.equal(ledger._dropBackoffs.size, MAX_BACKOFF_ENTRIES);
  assert.equal(ledger._vitalExitBackoffs.size, MAX_BACKOFF_ENTRIES);
  assert.equal(ledger._maintenanceBackoffs.size, MAX_BACKOFF_ENTRIES);
  assert.equal(ledger._dropBackoffs.has(0), false);
  assert.equal(ledger._dropBackoffs.has(MAX_BACKOFF_ENTRIES + 24), true);

  const mem = new TripMemory();
  for (let i = 0; i < 80; i++) {
    mem.markDoor({ x: i, y: 64, z: 0 }, 'oak_door');
  }
  assert.equal(mem.pendingDoors.size, 64);
  assert.equal(mem.pendingDoors.has('0,64,0'), false);
  assert.equal(mem.pendingDoors.has('79,64,0'), true);

  // EventLog selective wakeup: 200 non-attention telemetry events cause 0 read() calls on attention waiter.
  const log = new EventLog({ capacity: 300 });
  let readCount = 0;
  const origRead = log.read.bind(log);
  log.read = (...args) => {
    readCount++;
    return origRead(...args);
  };

  const waitPromise = log.waitForEvents({ after: 0, waitS: 2, attention: true, wakeFilter: isAttentionEvent });
  const baselineReads = readCount; // 1 initial read inside waitForEvents before subscribing
  for (let i = 0; i < 200; i++) {
    log.append('job_progress', { seq: i });
  }
  assert.equal(readCount, baselineReads);

  log.append('death', { reason: 'fell' });
  const result = await waitPromise;
  assert.equal(readCount, baselineReads + 1);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].type, 'death');
});

test('C1: observeReflex fast-path avoids terrain().cached() allocation inside routine interval when state is unchanged, but evaluates on fastHazard', () => {
  let terrainCalls = 0;
  let tacticalSampled = 0;
  const s = {
    gate: { done: true },
    lastReflexEvalAt: 1000,
    lastReflexHealth: 20,
    lastReflexFood: 20,
    lastReflexOxygen: 20,
    lastReflexSpawnSeq: 1,
    lastReflexSectionRev: 5,
    entitySpawnSeq: 1,
    lastDamageEventAt: -Infinity,
    lastNearWorldMutationAt: -Infinity,
    gazeCandidate: null,
    idleAloneSince: null,
    lastGazeAt: null,
    ambience: {
      weather: 'clear',
      weatherAt: 0,
      dayPhase: 'day',
      dayPhaseAt: 0,
      ownersInside: new Map(),
    },
    attackers: new Map(),
    _seenHostiles: new Set(),
    _seenCloseHostiles: new Set(),
    _seenFusingCreepers: new Set(),
    lastThreatSample: null,
    tactical: {
      due: () => false,
    },
  };
  const bot = {
    health: 20,
    food: 20,
    oxygenLevel: 20,
    thunderState: 0,
    isRaining: false,
    rainState: 0,
    time: { timeOfDay: 1000 },
    entity: { position: { x: 0, y: 64, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, isInLava: false, isInWater: false, isOnFire: false },
    entities: {},
  };
  const host = {
    data: { entitiesByName: {} },
    worldQuery: { localSectionRev: () => 5 },
    ownerRegistry: { isOwner: () => false },
    terrain: () => {
      terrainCalls++;
      return { cached: () => ({ at: () => ({ loaded: false }) }) };
    },
    _tacticalRevision: () => 'rev-1',
    _sampleTactical: () => { tacticalSampled++; },
  };

  driverReflexObserverMethods.observeReflex.call(host, s, bot, 1050, () => {});
  assert.equal(terrainCalls, 0);
  assert.equal(tacticalSampled, 0);

  // Triggering fastHazard (isInLava) bypasses fast-path and calls terrain().cached().
  bot.entity.isInLava = true;
  driverReflexObserverMethods.observeReflex.call(host, s, bot, 1060, () => {});
  assert.equal(terrainCalls, 1);
});

// --- C2: Observability & Debugging ---

test('C2: ScriptRunner preserves sourceURL stacks (<=1500 chars) & FlightRecorder + ActionArbiter + DaemonCore + logs-inspect trace cleanly', async (t) => {
  const dir = makeTempDir(t, 'gemini-ovo-c2-');
  const tendPath = join(dir, 'tend.js');
  writeFileSync(
    tendPath,
    'export async function run() { throw new Error("boom Bearer secret_tok_123"); }\n',
    'utf8',
  );
  const engine = new ChildProcessEngine({ prewarm: false });
  const runner = new ScriptRunner({ engine, wallMs: 5000, overrideDir: dir });
  t.after(() => runner.close());

  const res = await runner.run({ playbook: 'tend', params: {} }, () => ({}));
  assert.equal(res.state, 'error');
  assert.equal(typeof res.error?.details?.stack, 'string');
  assert.ok(res.error.details.stack.length <= 1500);
  assert.match(res.error.details.stack, /playbook:tend\.js/);

  // User script sourceURL stack test
  const userErr = await runner.run('function innerFail() { throw new Error("user_fail"); }\ninnerFail();', () => ({}));
  assert.equal(userErr.state, 'error');
  assert.match(userErr.error?.details?.stack ?? '', /user-script\.js/);

  // FlightRecorder request_id & step_id scrubbing + ActionArbiter lease trace
  const tracePath = join(dir, 'trace.ndjson');
  const recorder = new FlightRecorder({ tracePath, flushIntervalMs: 50 });
  const arbiterBody = { epoch: 1, releaseControlKeys: () => true, stopControls: () => true };
  const arbiter = new ActionArbiter(arbiterBody, { onTrace: (ev) => recorder.record(ev) });

  const lease1 = arbiter.acquire('job-1', 1, 3, { action: 'mine' });
  await arbiter.suspend(lease1, { reason: 'preempted' });
  assert.equal(arbiter.resume(lease1), true);
  await arbiter.revoke(lease1, { reason: 'preempted' });
  arbiter.markDirty('test_dirty', null);
  recorder.record({
    cat: 'mcp',
    event: 'call',
    epoch: 1,
    job_id: 'job-1',
    plan_id: 'plan-a',
    request_id: 'req-Bearer abcdef',
    step_id: 'step-2',
    detail: { diagnosis: 'stuck_on_door' },
  });
  await recorder.flush();
  await recorder.close();

  const events = parseTraceLines(readFileSync(tracePath, 'utf8'));
  const leaseEvents = events.filter((e) => e.cat === 'lease').map((e) => e.event);
  assert.deepEqual(leaseEvents, ['acquire', 'suspend', 'resume', 'revoke', 'dirty']);
  const mcpEv = events.find((e) => e.cat === 'mcp');
  assert.equal(mcpEv.request_id, 'req-Bearer [REDACTED]');
  assert.equal(mcpEv.step_id, 'step-2');

  // DaemonCore forwards body fallWater(unknown) and trace events, and metricsSnapshot includes recent_traces.
  const body = new FakeBodyAdapter({ inventory: { oak_planks: 4 } });
  const core = new DaemonCore({ body, tracePath: null });
  t.after(() => core.close());
  body.emit('fallWater', { ok: false, effects: FX.UNKNOWN, reason: 'no_bucket' });
  body.emit('trace', { cat: 'body', event: 'custom_probe', ok: true, detail: { state: 'warm' } });
  const snap = core.metricsSnapshot();
  assert.ok(Array.isArray(snap.recent_traces));
  assert.ok(snap.recent_traces.some((e) => e.cat === 'reflex' && e.event === 'fallWater'));
  assert.ok(snap.recent_traces.some((e) => e.cat === 'body' && e.event === 'custom_probe'));

  // logs-inspect rotated log ordering + formatTraceLine fields + --no-rotated flag
  const rotBase = join(dir, 'rot.ndjson');
  writeFileSync(`${rotBase}.2`, `${JSON.stringify({ ts: '2026-12-04T01:00:00.000Z', cat: 'c', event: 'oldest' })}\n`);
  writeFileSync(`${rotBase}.1`, `${JSON.stringify({ ts: '2026-12-04T01:01:00.000Z', cat: 'c', event: 'middle' })}\n`);
  writeFileSync(rotBase, `${JSON.stringify({ ts: '2026-12-04T01:02:00.000Z', cat: 'c', event: 'newest' })}\n`);

  const allCombined = parseTraceLines(readTraceWithRotated(rotBase)).map((e) => e.event);
  assert.deepEqual(allCombined, ['oldest', 'middle', 'newest']);
  const activeOnly = parseTraceLines(readTraceWithRotated(rotBase, { includeRotated: false })).map((e) => e.event);
  assert.deepEqual(activeOnly, ['newest']);
  assert.equal(parseLogsArgs(['--no-rotated']).includeRotated, false);

  const formatted = formatTraceLine({
    ts: '2026-12-04T07:58:00.000Z',
    level: 'warn',
    epoch: 4,
    job_id: 'job-9999aaaa',
    plan_id: 'plan-7',
    request_id: 'req-12',
    step_id: 'step-3',
    cat: 'txn',
    event: 'mc.place',
    ms: 55,
    ok: false,
    reason: 'write_fence',
    detail: { diagnosis: 'missing_receipt' },
  });
  assert.match(formatted, /ep=4/);
  assert.match(formatted, /plan=plan-7/);
  assert.match(formatted, /req=req-12/);
  assert.match(formatted, /step=step-3/);
  assert.match(formatted, /diagnosis=missing_receipt/);
});

// --- C3: Decoupling & Hub Type Tightening ---

test('C3: BodyPort fallWater uses onDirty callback, AutonomyStack exposes setters, and driver-helpers primitives work', async () => {
  let dirtyNotified = 0;
  let dirtyDirectlyMutated = false;
  const port = new BodyPort();
  port.epoch = 3;
  port.fallWaterReflex = true;
  const fakeArbiter = {
    body: port,
    get dirty() { return dirtyDirectlyMutated; },
    set dirty(v) { dirtyDirectlyMutated = Boolean(v); },
    lease: null,
    pausedLease: null,
    revoking: null,
    acquire: () => ({ signal: new AbortController().signal, guard() {} }),
    release: () => {},
  };
  const stopLatch = { halted: false, stopGeneration: 0 };
  port.bindFallWaterArbiter(fakeArbiter, stopLatch, {
    onDirty: () => { dirtyNotified++; },
  });
  const handle = port.tryAcquireFallWaterLease({ epoch: 3, stopGeneration: 0 });
  assert.ok(handle);
  handle.release({ effects: FX.UNKNOWN, ok: false });
  assert.equal(dirtyNotified, 1);
  assert.equal(dirtyDirectlyMutated, false);

  const stack = new AutonomyStack({ worldProfile: 'p1', dimension: 'overworld' });
  stack.setWorldProfile('p2');
  stack.setDimension('the_nether');
  assert.equal(stack._worldProfile, 'p2');
  assert.equal(stack._dimension, 'the_nether');

  // driver-helpers shared primitives
  const emitter = new EventEmitter();
  const ac = new AbortController();
  let ready = false;
  setTimeout(() => { ready = true; emitter.emit('tick'); }, 15);
  const ok = await waitForDriverCondition({ guard: () => {}, signal: ac.signal }, () => ready, 1000, [[emitter, 'tick']]);
  assert.equal(ok, true);

  const protectedCell = isDriverProtectedCell(
    {
      profile: { name: 'home' },
      blockPolicy: { isProtected: ({ pos }) => pos.x === 10 && pos.y === 64 && pos.z === 10 },
    },
    { x: 10.7, y: 64.2, z: 10.9 },
    'overworld',
  );
  assert.equal(protectedCell, true);

  const auth = getAuthoritativeItems(
    { item: (slot) => (slot === 9 ? { name: 'cobblestone' } : { name: 'dirt' }) },
    { inventory: { slots: Object.assign(new Array(46).fill(null), { 9: { slot: 9, name: 'cobblestone' }, 10: { slot: 10, name: 'stone' } }) } },
  );
  assert.deepEqual(auth.map((i) => i.name), ['cobblestone']);
});

// --- C4: MemoryStore Schema Migration ---

test('C4: MemoryStore runs versioned world & character migrations cleanly while preserving corrupt/future schema safety', async (t) => {
  const dir = makeTempDir(t, 'gemini-ovo-c4-');
  const store1 = new MemoryStore({ dir });
  await store1.load({ worldKey: 'w1', profile: 'p1' });
  store1.markLandmark({ worldKey: 'w1', id: 'base', label: 'Base', pos: { x: 1, y: 64, z: 2 } });
  store1.remember({ worldKey: 'w1', profile: 'p1', scope: 'character', id: 'carry_water', kind: 'lesson', text: 'Always carry water bucket' });
  await store1.flush();

  // Reopen with schemaVersion 2 + v1->v2 migrations.
  const store2 = new MemoryStore({
    dir,
    schemaVersion: 2,
    worldMigrations: {
      1: (doc) => ({
        ...doc,
        schemaVersion: 2,
        notes: [...(Array.isArray(doc.notes) ? doc.notes : []), { id: 'mig-1', text: 'migrated_world_v2', at: 1 }],
      }),
    },
    characterMigrations: {
      1: (doc) => ({
        ...doc,
        schemaVersion: 2,
        lessons: [...(Array.isArray(doc.lessons) ? doc.lessons : []), { id: 'mig-c1', text: 'migrated_char_v2', at: 1 }],
      }),
    },
  });
  const { world, character } = await store2.load({ worldKey: 'w1', profile: 'p1' });
  assert.equal(store2.warnings.length, 0);
  assert.equal(world.schemaVersion, 2);
  assert.equal(character.schemaVersion, 2);
  assert.ok(world.notes.some((n) => n.text === 'migrated_world_v2'));
  assert.ok(character.lessons.some((l) => l.text === 'migrated_char_v2'));
  await store2.flush();

  // Verify persisted migrated v2 JSON on disk.
  const persistedWorld = JSON.parse(readFileSync(store2._worldFilePath('w1'), 'utf8'));
  const persistedChar = JSON.parse(readFileSync(store2._characterFilePath('p1'), 'utf8'));
  assert.equal(persistedWorld.schemaVersion, 2);
  assert.equal(persistedChar.schemaVersion, 2);

  // Future schemaVersion (99) must trigger memory_invalid_schema and NOT overwrite disk.
  const storeFuture = new MemoryStore({ dir, schemaVersion: 1 });
  await storeFuture.load({ worldKey: 'w1', profile: 'p1' });
  assert.ok(storeFuture.warnings.some((w) => w.code === 'memory_invalid_schema'));
  const stillV2 = JSON.parse(readFileSync(store2._worldFilePath('w1'), 'utf8'));
  assert.equal(stillV2.schemaVersion, 2);
});

// --- Phase 3A: Runner IPC Single-Pass JSON, Budgets, Trace Hooks & physicsTick Optimizations ---

test('P3A: Runner IPC uses single-pass argsJson/resJson, relaxes quiesce timeout (100/250ms), and emits runner trace events', async (t) => {
  const defaultRunner = new ScriptRunner({ overrideDir: null });
  const clampedRunner = new ScriptRunner({ quiesceTimeoutMs: 999, overrideDir: null });
  t.after(() => Promise.all([defaultRunner.close(), clampedRunner.close()]));
  assert.equal(defaultRunner.quiesceTimeoutMs, 100);
  assert.equal(clampedRunner.quiesceTimeoutMs, 250);

  const wireCalls = [];
  const wireReplies = [];
  const traces = [];
  const engine = new ChildProcessEngine({ prewarm: false });
  const origFresh = engine.fresh.bind(engine);
  engine.fresh = () => {
    const slot = origFresh();
    const origSend = slot.send.bind(slot);
    slot.send = (frame, cb) => {
      if (frame?.type === 'reply') wireReplies.push(frame);
      return origSend(frame, cb);
    };
    return slot;
  };
  const origStart = engine.start.bind(engine);
  engine.start = (rx, opts) => origStart((frame) => {
    if (frame?.type === 'call') wireCalls.push(frame);
    rx(frame);
  }, opts);

  const runner = new ScriptRunner({
    engine,
    wallMs: 6000,
    idleTimeoutMs: 200,
    maxWorkerRssBytes: 1024,
    overrideDir: null,
    onTrace: (ev) => traces.push(ev),
  });
  t.after(() => runner.close());

  const okRes = await runner.run(
    'return await mc.observe({ what: "state" });',
    (_id, args) => ({ echoed: args.what, ok: true }),
  );
  await runner.waitForHandoff();
  assert.equal(okRes.state, 'ok', JSON.stringify(okRes.error));
  assert.deepEqual(okRes.returned, { echoed: 'state', ok: true });
  assert.equal(wireCalls.length, 1);
  assert.equal(typeof wireCalls[0].argsJson, 'string');
  assert.equal('args' in wireCalls[0], false);
  assert.equal(wireReplies.length, 1);
  assert.equal(typeof wireReplies[0].resJson, 'string');
  assert.equal('value' in wireReplies[0], false);
  assert.ok(traces.some((e) => e.cat === 'runner' && e.event === 'runner.cold_fork'));
  assert.ok(traces.some((e) => e.cat === 'runner' && e.event === 'runner.rss_evict'));
  assert.ok(traces.some((e) => e.cat === 'runner' && e.event === 'runner.kill'));

  // Idle timeout emits runner.idle_timeout + runner.kill
  const loopRes = await runner.run('while (true) {}', () => ({}), { wallMs: 5000, idleTimeoutMs: 120 });
  assert.equal(loopRes.state, 'error');
  assert.equal(loopRes.error?.code, E.TIMEOUT);
  assert.ok(traces.some((e) => e.cat === 'runner' && e.event === 'runner.idle_timeout'));
});

test('P3A: steady water 120ms throttle, sync forceEval coalescing, _defenseCache kit reuse, and TacticalContext atXYZ + frozen read', async (t) => {
  // 1. Steady isInWater throttled at 120ms; acute oxygenLevel < 20 bypasses immediately
  let terrainCalls = 0;
  const s = {
    gate: { done: true },
    lastReflexEvalAt: 1000,
    lastReflexInWater: true,
    lastReflexHealth: 20,
    lastReflexFood: 20,
    lastReflexOxygen: 20,
    lastReflexSpawnSeq: 1,
    lastReflexSectionRev: 5,
    entitySpawnSeq: 1,
    lastDamageEventAt: -Infinity,
    lastNearWorldMutationAt: -Infinity,
    gazeCandidate: null,
    idleAloneSince: null,
    lastGazeAt: null,
    ambience: { weather: 'clear', weatherAt: 0, dayPhase: 'day', dayPhaseAt: 0, ownersInside: new Map() },
    attackers: new Map(),
    _seenHostiles: new Set(),
    _seenCloseHostiles: new Set(),
    _seenFusingCreepers: new Set(),
    lastThreatSample: null,
    tactical: { due: () => false },
  };
  const bot = {
    health: 20, food: 20, oxygenLevel: 20, thunderState: 0, isRaining: false, rainState: 0,
    time: { timeOfDay: 1000 },
    entity: { position: { x: 0, y: 64, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, isInLava: false, isInWater: true, isOnFire: false },
    entities: {},
  };
  const host = {
    data: { entitiesByName: {} },
    worldQuery: { localSectionRev: () => 5 },
    ownerRegistry: { isOwner: () => false },
    terrain: () => { terrainCalls++; return { cached: () => ({ at: () => ({ loaded: false }) }) }; },
    _tacticalRevision: () => 'rev-1',
    _sampleTactical: () => {},
  };
  driverReflexObserverMethods.observeReflex.call(host, s, bot, 1050, () => {});
  assert.equal(terrainCalls, 0);
  driverReflexObserverMethods.observeReflex.call(host, s, bot, 1120, () => {});
  assert.equal(terrainCalls, 1);
  bot.oxygenLevel = 18;
  driverReflexObserverMethods.observeReflex.call(host, s, bot, 1150, () => {});
  assert.equal(terrainCalls, 2);

  // 2. Synchronous forceEval burst in BotEventBridge coalesces to 1 immediate + 1 trailing microtask eval
  const mockBot = Object.assign(new EventEmitter(), {
    _client: Object.assign(new EventEmitter(), { write: () => true }),
    username: 'Bot', version: '1.20.1', game: { dimension: 'overworld' },
    time: { timeOfDay: 6000 }, health: 20, food: 20, oxygenLevel: 20, quickBarSlot: 0,
    entities: {}, players: {},
    entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, pitch: 0, onGround: true, effects: {} },
    inventory: { slots: Array(46).fill(null), emptySlotCount: () => 36 },
    blockAt: () => ({ name: 'air', stateId: 0, boundingBox: 'empty' }),
    end() {},
  });
  const driver = createMineflayerDriver(
    { name: 'local', version: '1.20.1', host: '127.0.0.1', port: 25565, auth: 'offline', username: 'Bot' },
    { createBotImpl: () => mockBot },
  );
  await driver.connect(1);
  t.after(() => driver.disconnect());
  let forceEvalCalls = 0;
  driver.reflexObserver.observeReflex = (_s, _b, _now, _ev, opts) => { if (opts?.forceEval) forceEvalCalls++; };
  mockBot._client.emit('damage_event', { entityId: 1, sourceTypeId: 0, sourceCauseId: 0, sourceDirectId: 0 });
  mockBot._client.emit('entity_status', { entityId: 1, entityStatus: 30 });
  mockBot._client.emit('set_cooldown', { itemID: driver.data.itemsByName.shield.id, cooldownTicks: 100 });
  mockBot.emit('health');
  assert.equal(forceEvalCalls, 1);
  await Promise.resolve();
  assert.equal(forceEvalCalls, 2);

  // 3. planDefense caches kit in _defenseCache + buildFullCombatKit O(N) healthyPool parity
  const enchSword = { slot: 36, name: 'iron_sword', count: 1, damage: 248, maxDurability: 250, enchants: [{ name: 'sharpness', lvl: 3 }] };
  const backupSword = { slot: 37, name: 'iron_sword', count: 1, damage: 10, maxDurability: 250 };
  const builtKit = buildFullCombatKit({ items: [enchSword, backupSword], equipment: { hand: enchSword } });
  assert.equal(builtKit.bestWeapon?.slot, 37);

  const obs = new DriverReflexObserver(driver);
  const ds = driver.session;
  const fakeThreat = { scope: { epoch: 1, dimension: 'overworld', sectionRev: 0, localSectionRev: 0 }, threats: [], projectiles: [], clouds: [], damageWindow: { totalLoss: 0, events: [] }, shield: { equipped: false, raised: false }, weapon: { name: null, slot: 36, cooldownMs: 250 } };
  const first = obs.planDefense(ds, mockBot, 1000, [], new Set(), fakeThreat);
  const second = obs.planDefense(ds, mockBot, 1050, [], new Set(), fakeThreat);
  assert.equal(Object.is(first.kit, second.kit), true);
  ds.shieldRaised = true;
  const third = obs.planDefense(ds, mockBot, 1060, [], new Set(), fakeThreat);
  assert.equal(Object.is(second.kit, third.kit), false);

  // 4. TacticalContext.sample uses terrain.atXYZ (0 at() calls in 486-cell loop) & read() caches deeply-frozen snapshot
  const baseTerrain = new TerrainView({ rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air') }).cached();
  let atCalls = 0, atXyzCalls = 0;
  const spyTerrain = Object.create(baseTerrain);
  spyTerrain.at = (p) => { atCalls++; return baseTerrain.at(p); };
  spyTerrain.atXYZ = (x, y, z) => { atXyzCalls++; return baseTerrain.atXYZ(x, y, z); };
  const tc = new TacticalContext();
  const sampleArgs = {
    epoch: 1, dimension: 'overworld', now: 1000, revision: 'r1', terrain: spyTerrain, world: null, query: null,
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, pitch: 0, onGround: true, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    ledger: { slots: new Map() }, data: { itemsByName: {} },
  };
  tc.sample(sampleArgs);
  assert.ok(atXyzCalls >= 486, `expected >=486 atXYZ calls, got ${atXyzCalls}`);
  assert.ok(atCalls < 10, `expected <10 at() calls, got ${atCalls}`);
  const snap1 = tc.read(1, 'overworld');
  const snap2 = tc.read(1, 'overworld');
  assert.equal(Object.is(snap1, snap2), true);
  assert.equal(Object.isFrozen(snap1) && Object.isFrozen(snap1.pose) && Object.isFrozen(snap1.terrain), true);
  tc.sample({ ...sampleArgs, now: 2000, revision: 'r2' });
  const snap3 = tc.read(1, 'overworld');
  assert.equal(Object.is(snap2, snap3), false);
  assert.equal(snap3.rev, snap1.rev + 1);
});
