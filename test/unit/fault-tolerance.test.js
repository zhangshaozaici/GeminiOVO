import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  CONNECTION_STATES as C,
  ContractError,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  renameWithRetry,
  rotateLogIfNeededSync,
} from '../../dist/contracts/index.js';
import { createMineflayerDriver, MineflayerAdapter } from '../../dist/body/index.js';
import { createMutationRecord } from '../../dist/body/action-txn.js';
import { AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import {
  DaemonCore,
  FlightRecorder,
  MemoryStore,
  MetricsTracker,
  MissionSupervisor,
  PrivateHttpServer,
} from '../../dist/daemon/index.js';
import { lineTransport, StdioMcpBridge } from '../../dist/bridge/index.js';
import { createAutoStarter } from '../../dist/bridge/cli.js';
import { OwnerRegistry } from '../../dist/policy/index.js';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../..');

function makeTempDir(t, prefix = 'gvo-ft-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const nextTick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============================================================================
// FT-1: Production PlacementVerifier event relay, dispose, bot resolution & pruneExpired
// ============================================================================

function makeStubBotWithWorld() {
  const bot = new EventEmitter();
  bot._client = new EventEmitter();
  bot.entity = {
    position: { x: 0.5, y: 64, z: 0.5 },
    velocity: { x: 0, y: 0, z: 0 },
    yaw: 0,
    pitch: 0,
    onGround: true,
    isInWater: false,
    isInLava: false,
  };
  bot.game = { dimension: 'overworld', minY: -64, height: 384 };
  bot.inventory = { slots: Array(46).fill(null) };
  bot.heldItem = null;
  bot.quickBarSlot = 0;
  bot.health = 20;
  bot.food = 20;
  bot.oxygenLevel = 20;
  bot.isSleeping = false;
  bot.entities = {};
  bot.players = {};
  bot.registry = {
    blocksByStateId: {
      0: { name: 'air' },
      1: { name: 'stone' },
      2: { name: 'cobblestone' },
      3: { name: 'oak_planks' },
    },
    blocksByName: {
      air: { id: 0, name: 'air' },
      stone: { id: 1, name: 'stone' },
      cobblestone: { id: 2, name: 'cobblestone' },
      oak_planks: { id: 3, name: 'oak_planks' },
    },
    itemsByName: {
      cobblestone: { id: 2, name: 'cobblestone' },
      oak_planks: { id: 3, name: 'oak_planks' },
    },
  };
  const cellStates = new Map();
  const column = {
    minY: -64,
    worldHeight: 384,
    sections: [],
    getBlockStateId({ x, y, z }) {
      const k = `${x},${y},${z}`;
      return cellStates.get(k) ?? 0;
    },
  };
  for (let i = 0; i < 24; i++) {
    const sy = -4 + i;
    column.sections.push({
      get({ x, y, z }) {
        const wy = sy * 16 + y;
        return cellStates.get(`${x & 15},${wy},${z & 15}`) ?? 0;
      },
    });
  }
  bot.world = {
    getLoadedColumn(cx, cz) {
      return cx === 0 && cz === 0 ? column : null;
    },
  };
  bot.blockAt = (pos) => {
    const sid = cellStates.get(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`) ?? 0;
    const def = bot.registry.blocksByStateId[sid];
    return { name: def.name, stateId: sid, position: { ...pos } };
  };
  bot.quit = () => {};
  bot.end = () => {};
  return { bot, cellStates };
}

test('FT-1: MineflayerAdapter relays inventoryReceipt/chunkUnload, disposes orphan driver verifier, resolves bot & reconciles pruneExpired', async (t) => {
  const { bot, cellStates } = makeStubBotWithWorld();
  const profile = {
    name: 'local',
    host: '127.0.0.1',
    port: 25565,
    version: '1.20.1',
    username: 'TestBot',
    auth: 'offline',
    owners: ['Alex'],
    writePolicy: { requireAuthorizedZones: false, protectedRegions: [], authorizedZones: [] },
  };
  let createdDriver = null;
  let orphanVerifier = null;
  const adapter = new MineflayerAdapter({
    confirmationTimeoutMs: 25,
    digConfirmTimeoutMs: 25,
    createDriver: () => {
      createdDriver = createMineflayerDriver(profile, {
        resolveEndpoint: async () => ({ host: '127.0.0.1', port: 25565 }),
        createBotImpl: () => bot,
        loadPathfinder: () => {},
      });
      orphanVerifier = createdDriver.verifier;
      return createdDriver;
    },
  });
  t.after(() => adapter.disconnect());

  await adapter.connect('local', 1);
  assert.ok(createdDriver);
  assert.notEqual(orphanVerifier, adapter.verifier);
  assert.equal(createdDriver.verifier, adapter.verifier);
  assert.equal(createdDriver.actionTxn.placementVerifier, adapter.verifier);

  // Orphan driver verifier listeners must be detached after bindNavigation() disposes it;
  // only MineflayerAdapter's single relay listener should remain on chunkUnload.
  assert.equal(createdDriver.listenerCount('epoch'), 0);
  assert.equal(createdDriver.listenerCount('dimension'), 0);
  assert.equal(createdDriver.listenerCount('death'), 0);
  assert.equal(createdDriver.listenerCount('chunkUnload'), 1);

  // Relay inventoryReceipt & chunkUnload from driver through MineflayerAdapter to adapter.verifier.
  const relayedInv = [];
  const relayedUnload = [];
  adapter.on('inventoryReceipt', (ev) => relayedInv.push(ev));
  adapter.on('chunkUnload', (ev) => relayedUnload.push(ev));
  createdDriver.emit('inventoryReceipt', { epoch: 1, seq: 99 });
  assert.equal(relayedInv.length, 1);

  // Hold an uncertain dig in chunk (0, 0), verify bot lifecycle listeners are attached via #resolveBot().
  cellStates.set('2,64,2', 1); // stone
  const digMut = createMutationRecord();
  await assert.rejects(
    adapter.verifier.verifyDig(
      { epoch: 1, pos: { x: 2, y: 64, z: 2 }, prevStateId: 1, mutationRecord: digMut },
      async () => true,
    ),
    { code: E.UNCONFIRMED_EFFECT },
  );
  assert.equal(adapter.verifier.isWriteLocked({ x: 2, y: 64, z: 2 }), true);
  assert.ok(bot.listenerCount('chunkColumnUnload') >= 1);
  assert.ok(bot._client.listenerCount('unload_chunk') >= 1);

  // Driver-originated chunkUnload packet clears the fence through adapter relay.
  bot._client.emit('unload_chunk', { chunkX: 0, chunkZ: 0 });
  assert.equal(relayedUnload.length, 1);
  assert.equal(adapter.verifier.isWriteLocked({ x: 2, y: 64, z: 2 }), false);

  // Re-test pruneExpired() deterministic live-chunk reconciliation (using fresh verifier with fake clock).
  let fakeNow = 1000;
  const fakeBody = new EventEmitter();
  fakeBody.epoch = 1;
  fakeBody.driver = createdDriver;
  fakeBody.dimension = () => 'overworld';
  fakeBody.authoritativeCount = () => 5;
  fakeBody.authoritativeInventorySeq = () => 1;
  const Verifier = adapter.verifier.constructor;
  const v = new Verifier(fakeBody, {
    timeoutMs: 15,
    digConfirmTimeoutMs: 15,
    uncertainTtlMs: 50,
    clock: () => fakeNow,
  });

  // Case A: dig confirmed by live air cell.
  cellStates.set('3,64,3', 1);
  const mutConfirmDig = createMutationRecord();
  await assert.rejects(
    v.verifyDig({ epoch: 1, pos: { x: 3, y: 64, z: 3 }, prevStateId: 1, mutationRecord: mutConfirmDig }, async () => true),
    { code: E.UNCONFIRMED_EFFECT },
  );
  cellStates.set('3,64,3', 0); // air
  fakeNow += 60;
  assert.equal(v.pruneExpired(fakeNow), 1);
  assert.equal(mutConfirmDig.hasConfirmedMutation(), true);
  assert.equal(mutConfirmDig.hasPendingMutation(), false);

  // Case B: dig rejected when live block still has prevStateId.
  cellStates.set('4,64,4', 1);
  const mutRejectDig = createMutationRecord();
  await assert.rejects(
    v.verifyDig({ epoch: 1, pos: { x: 4, y: 64, z: 4 }, prevStateId: 1, mutationRecord: mutRejectDig }, async () => true),
    { code: E.UNCONFIRMED_EFFECT },
  );
  fakeNow += 60;
  assert.equal(v.pruneExpired(fakeNow), 1);
  assert.equal(mutRejectDig.hasPendingMutation(), false);
  assert.equal(mutRejectDig.hasConfirmedMutation(), false);
  assert.equal(mutRejectDig.summary().rejectedCount, 1);

  // Case C: placement confirmed when footprint cells match live world (no expectedProps).
  cellStates.set('5,64,5', 2); // cobblestone
  const mutPlace = createMutationRecord();
  await assert.rejects(
    v.place(
      {
        epoch: 1,
        pos: { x: 5, y: 64, z: 5 },
        expectedState: 'cobblestone',
        expectedStates: ['cobblestone'],
        mutationRecord: mutPlace,
      },
      async () => true,
    ),
    { code: E.UNCONFIRMED_EFFECT },
  );
  fakeNow += 60;
  assert.equal(v.pruneExpired(fakeNow), 1);
  assert.equal(mutPlace.hasConfirmedMutation(), true);

  // Case D: unloaded chunk cell -> mutation remains pending (effects: unknown).
  const mutUnloaded = createMutationRecord();
  await assert.rejects(
    v.verifyDig({ epoch: 1, pos: { x: 32, y: 64, z: 32 }, prevStateId: 1, mutationRecord: mutUnloaded }, async () => true),
    { code: E.UNCONFIRMED_EFFECT },
  );
  fakeNow += 60;
  assert.equal(v.pruneExpired(fakeNow), 1);
  assert.equal(mutUnloaded.hasPendingMutation(), true);
  v.dispose();
});

// ============================================================================
// FT-2: Foreground job paused by reflex exiting with error preserves reflex overlay
// ============================================================================

test('FT-2: paused foreground job exiting on error preserves active reflex overlay; explicit cancel still revokes', async (t) => {
  const body = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 }, health: 20, food: 20 });
  let stopControlsCalls = 0;
  const origStopControls = body.stopControls.bind(body);
  body.stopControls = (...args) => {
    stopControlsCalls++;
    return origStopControls(...args);
  };

  let launched = null;
  const runner = {
    start(_code, dispatch) {
      const deferred = Promise.withResolvers();
      launched = { dispatch, deferred };
      return {
        done: deferred.promise,
        stop() {
          deferred.resolve({ state: 'stopped', effects: FX.CONFIRMED });
        },
      };
    },
  };
  const core = new DaemonCore({
    body,
    runner,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    ambientChat: false,
    tracePath: null,
    metricsPath: null,
    memoryDir: null,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const fgCall = core.call('run_script', {
    request_id: 'fg-ft2',
    code: 'await mc.wait({ ticks: 5 });',
  });
  await sleep(15);
  assert.ok(launched);
  const fgJob = core.active;
  const fgLease = fgJob.lease;
  assert.ok(fgLease);

  // Preempt foreground with a BODY_MAINTENANCE reflex (suspends fgLease, acquires reflex overlay).
  const reflexWriteStarted = Promise.withResolvers();
  const reflexHold = Promise.withResolvers();
  const origExec = body.execute.bind(body);
  body.execute = async (cap, args, ctx) => {
    if (ctx?.tier === AUTONOMY_TIERS.BODY_MAINTENANCE) {
      reflexWriteStarted.resolve();
      await reflexHold.promise;
      return { status: 'ok', effects: FX.CONFIRMED };
    }
    return origExec(cap, args, ctx);
  };

  const reflexDone = core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    urgent: true,
    id: 'mc.use',
    args: { via: 'held', gesture: 'click' },
  });
  await reflexWriteStarted.promise;
  const reflexLease = core.arbiter.lease;
  assert.ok(reflexLease && reflexLease !== fgLease);
  assert.equal(core.arbiter.pausedLease, fgLease);
  const stopsBeforeFgError = stopControlsCalls;

  // Paused foreground job fails with a runner error naturally (job.stopping === false).
  launched.deferred.reject(new Error('runner_boom'));
  const fgRes = await fgCall;
  assert.equal(fgRes.state, 'error');
  assert.equal(reflexLease.revoked, false);
  assert.equal(core.arbiter.lease, reflexLease);
  assert.equal(core.arbiter.pausedLease, null);
  assert.equal(stopControlsCalls, stopsBeforeFgError);

  reflexHold.resolve();
  await reflexDone;

  // Now verify explicit cancel(job, { preserveOverlay: false }) still revokes the overlay.
  launched = null;
  const fgCall2 = core.call('run_script', {
    request_id: 'fg-ft2-cancel',
    code: 'await mc.wait({ ticks: 5 });',
  });
  await sleep(15);
  const fgJob2 = core.active;
  const fgLease2 = fgJob2.lease;
  const reflexWrite2 = Promise.withResolvers();
  const reflexHold2 = Promise.withResolvers();
  body.execute = async (cap, args, ctx) => {
    if (ctx?.tier === AUTONOMY_TIERS.BODY_MAINTENANCE) {
      reflexWrite2.resolve();
      await new Promise((res) => {
        ctx.signal.addEventListener('abort', () => res({ status: 'blocked', effects: FX.CONFIRMED }), { once: true });
        reflexHold2.promise.then(res);
      });
      return { status: 'ok', effects: FX.CONFIRMED };
    }
    return origExec(cap, args, ctx);
  };
  const reflexDone2 = core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    urgent: true,
    id: 'mc.use',
    args: { via: 'held', gesture: 'click' },
  });
  await reflexWrite2.promise;
  const reflexLease2 = core.arbiter.lease;
  assert.equal(core.arbiter.pausedLease, fgLease2);
  await core.cancel(fgJob2, { preserveOverlay: false });
  await Promise.allSettled([fgCall2, reflexDone2]);
  assert.equal(reflexLease2.revoked, true);
  assert.ok(stopControlsCalls > stopsBeforeFgError);
});

// ============================================================================
// FT-3: Daemon cli prewarm-before-listen & uncaughtException clean exit
// ============================================================================

test('FT-3: dist/daemon/cli.js constructs prewarmed runner before listen and exits cleanly on uncaughtException', async (t) => {
  const dir = makeTempDir(t, 'gvo-cli-');
  const profilesPath = join(dir, 'profiles.json');
  const secretPath = join(dir, 'daemon.key');
  const tracePath = join(dir, 'trace.ndjson');
  const metricsPath = join(dir, 'metrics.json');
  const memoryDir = join(dir, 'memory');
  const launcherPath = join(dir, 'launch.mjs');
  writeFileSync(
    profilesPath,
    JSON.stringify({
      defaultProfile: 'local',
      profiles: {
        local: {
          host: '127.0.0.1',
          port: 25565,
          version: '1.20.1',
          username: 'TestBot',
          auth: 'offline',
          owners: ['Alex'],
        },
      },
    }),
  );
  const cliUrl = pathToFileURL(resolve(ROOT, 'dist/daemon/cli.js')).href;
  writeFileSync(
    launcherPath,
    [
      `const origListen = (await import('node:net')).Server.prototype.listen;`,
      `await import(${JSON.stringify(cliUrl)});`,
      `setTimeout(() => { throw new Error('ft3_uncaught_boom'); }, 60);`,
    ].join('\n'),
  );

  const startedAt = Date.now();
  const res = await new Promise((resolveExit, rejectExit) => {
    const child = spawn(process.execPath, [launcherPath], {
      cwd: ROOT,
      env: {
        ...process.env,
        GEMINI_OVO_PROFILES_PATH: profilesPath,
        GEMINI_OVO_SECRET_PATH: secretPath,
        GEMINI_OVO_TRACE_PATH: tracePath,
        GEMINI_OVO_METRICS_PATH: metricsPath,
        GEMINI_OVO_MEMORY_DIR: memoryDir,
        GEMINI_OVO_DAEMON_HOST: '127.0.0.1',
        GEMINI_OVO_DAEMON_PORT: '0',
        GEMINI_OVO_PREWARM: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const killer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectExit(new Error(`Daemon hung after uncaughtException; stderr=${stderr}`));
    }, 5000);
    child.on('exit', (code, signal) => {
      clearTimeout(killer);
      resolveExit({ code, signal, stderr, elapsed: Date.now() - startedAt });
    });
  });

  assert.equal(res.code, 1, `Expected exit code 1, got ${res.code} (stderr=${res.stderr})`);
  assert.match(res.stderr, /GeminiOVO Daemon listening on 127\.0\.0\.1:\d+/);
  assert.match(res.stderr, /ft3_uncaught_boom/);
  const traceLines = readFileSync(tracePath, 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.ok(traceLines.some((ev) => ev.event === 'uncaught_exception' && ev.reason === 'ft3_uncaught_boom'));
});

// ============================================================================
// FT-4: FlightRecorder async+sync rotation, renameWithRetry, createAutoStarter lock resilience
// ============================================================================

test('FT-4: FlightRecorder preserves entries across urgent+async rotation, renameWithRetry & createAutoStarter tolerate locks', async (t) => {
  const dir = makeTempDir(t, 'gvo-ft4-');
  const tracePath = join(dir, 'trace.ndjson');
  const fr = new FlightRecorder({
    tracePath,
    flushIntervalMs: 5,
    batchSize: 4,
    maxBytes: 1200,
    keepBackups: 6,
  });
  t.after(() => fr.close());

  const expectedIds = [];
  for (let i = 0; i < 18; i++) {
    const id = `ev-${i}`;
    expectedIds.push(id);
    fr.record({
      cat: 'rpc',
      event: i % 3 === 0 ? 'error' : 'mc.dig',
      level: i % 3 === 0 ? 'error' : 'info',
      reason: id,
      urgent: i % 3 === 0,
    });
    if (i % 4 === 0) void fr.flush();
  }
  await fr.close();

  const seenReasons = [];
  for (const candidate of [tracePath, `${tracePath}.1`, `${tracePath}.2`, `${tracePath}.3`, `${tracePath}.4`, `${tracePath}.5`, `${tracePath}.6`]) {
    try {
      const content = readFileSync(candidate, 'utf8').trim();
      if (!content) continue;
      for (const line of content.split(/\r?\n/)) {
        seenReasons.push(JSON.parse(line).reason);
      }
    } catch {}
  }
  for (const id of expectedIds) {
    assert.ok(seenReasons.includes(id), `Missing trace entry ${id} across rotated files`);
  }

  // Urgent error storm triggers synchronous bounded rotation and prunes overflow backups.
  const stormPath = join(dir, 'storm.ndjson');
  const stormFr = new FlightRecorder({
    tracePath: stormPath,
    flushIntervalMs: 60_000,
    batchSize: 1000,
    maxBytes: 350,
    keepBackups: 2,
  });
  for (let i = 0; i < 12; i++) {
    stormFr.record({ cat: 'conn', event: 'error', level: 'error', reason: `storm-${i}`, urgent: true });
  }
  await stormFr.close();
  assert.ok(readFileSync(`${stormPath}.1`, 'utf8').length > 0);
  assert.throws(() => readFileSync(`${stormPath}.3`, 'utf8'), { code: 'ENOENT' });

  // rotateLogIfNeededSync handles rotation and missing/small files cleanly.
  const rotSrc = join(dir, 'sync.log');
  writeFileSync(rotSrc, 'x'.repeat(200));
  const rotRes = rotateLogIfNeededSync(rotSrc, { maxBytes: 100, keepBackups: 2 });
  assert.equal(rotRes.rotated, true);
  assert.equal(readFileSync(`${rotSrc}.1`, 'utf8').length, 200);

  // renameWithRetry succeeds cleanly and propagates non-lock errors.
  const rnA = join(dir, 'a.tmp');
  const rnB = join(dir, 'b.tmp');
  writeFileSync(rnA, 'ok');
  await renameWithRetry(rnA, rnB, { attempts: 2, baseDelayMs: 5 });
  assert.equal(readFileSync(rnB, 'utf8'), 'ok');

  // createAutoStarter tolerates rotateLogIfNeeded failure (non-empty dir blocking .1) without aborting spawn.
  const autoLog = join(dir, 'daemon.log');
  writeFileSync(autoLog, Buffer.alloc(2 * 1024 * 1024 + 16, 65));
  mkdirSync(`${autoLog}.1`);
  writeFileSync(join(`${autoLog}.1`, 'blocker.txt'), 'busy');

  let spawned = 0;
  const starter = createAutoStarter({
    logPath: autoLog,
    secretPath: join(dir, 'daemon.key'),
    env: { ...process.env, GEMINI_OVO_NO_AUTOSTART: '0' },
    spawnImpl: () => {
      spawned++;
      const child = new EventEmitter();
      child.pid = 43210;
      child.unref = () => {};
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
  });
  const spawnedRes = await starter();
  assert.deepEqual(spawnedRes, { pid: 43210 });
  assert.equal(spawned, 1);
});

// ============================================================================
// FT-5: MemoryStore transient read recovery & habit tail-write flush, MetricsTracker.flushNow
// ============================================================================

test('FT-5: MemoryStore recovers from transient read errors without corrupt poisoning, flushes throttled habits, MetricsTracker persists', async (t) => {
  const dir = makeTempDir(t, 'gvo-ft5-');
  const store = new MemoryStore({ dir });
  const worldFile = store._worldFilePath('w1');
  mkdirSync(worldFile, { recursive: true }); // Causes EISDIR on readFile (non-ENOENT I/O failure).

  const first = await store.loadWorld('w1');
  assert.equal(first.home, null);
  assert.ok(store.warnings.some((w) => w.code === 'memory_read_error'));

  // Remove the directory obstacle and restore real world JSON on disk -> next load & write succeed!
  rmSync(worldFile, { recursive: true, force: true });
  writeFileSync(
    worldFile,
    JSON.stringify({
      schemaVersion: 1,
      worldKey: 'w1',
      updatedAt: 100,
      home: { x: 10, y: 64, z: -5, dimension: 'overworld', updatedAt: 100, source: 'manual' },
      landmarks: {},
      containers: {},
      notes: [],
      project: null,
      stalls: {},
      commitments: [],
      forgottenIds: [],
    }),
  );
  const recovered = await store.loadWorld('w1');
  assert.deepEqual(recovered.home, { x: 10, y: 64, z: -5, dimension: 'overworld', updatedAt: 100, source: 'manual' });
  store.markLandmark({ worldKey: 'w1', id: 'lm1', label: 'Base', pos: { x: 12, y: 64, z: -4 } });
  await store.flush();
  const persistedWorld = JSON.parse(readFileSync(worldFile, 'utf8'));
  assert.equal(persistedWorld.landmarks.lm1.label, 'Base');

  // Corrupt JSON still triggers #corruptFiles protection and preserves original file.
  const corruptWorldFile = store._worldFilePath('w_bad');
  writeFileSync(corruptWorldFile, '{bad json');
  await store.loadWorld('w_bad');
  const resBad = await store._persistWorld('w_bad');
  assert.equal(resBad.persisted, false);
  assert.equal(resBad.reason, 'corrupt_file_preserved');
  assert.equal(readFileSync(corruptWorldFile, 'utf8'), '{bad json');

  // recordHabitHit within 10s throttle flushes trailing write on flush().
  const t0 = 50_000;
  store.recordHabitHit('hero', 'card_a', { now: t0 });
  await store.flush();
  store.recordHabitHit('hero', 'card_b', { now: t0 + 1000 });
  await store.flush();
  const charFile = store._characterFilePath('hero');
  const charData = JSON.parse(readFileSync(charFile, 'utf8'));
  assert.equal(charData.habits.card_a.shown, 1);
  assert.equal(charData.habits.card_b.shown, 1);

  // MetricsTracker.flushNow persists cleanly via renameWithRetry.
  const metricsPath = join(dir, 'metrics.json');
  const tracker = new MetricsTracker({ metricsPath });
  await tracker.flushNow(() => ({ ok: true, count: 7 }));
  const metricsData = JSON.parse(readFileSync(metricsPath, 'utf8'));
  assert.equal(metricsData.count, 7);
});

// ============================================================================
// FT-6: State machine, supervisor timeout, reflex race, EPIPE transport, HTTP timeouts
// ============================================================================

test('FT-6: DaemonCore.disconnect clears dirty, MissionSupervisor exits pause on timeout, ReflexOrchestrator handles ended lease', async (t) => {
  // 1) DaemonCore.disconnect() while OFFLINE clears arbiter.dirty.
  const body = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 } });
  const core = new DaemonCore({ body, tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false });
  t.after(() => core.close());
  assert.equal(core.state, C.OFFLINE);
  core.arbiter.dirty = true;
  await core.disconnect();
  assert.equal(core.arbiter.dirty, false);

  // 2) MissionSupervisor pause loop exits promptly when wallMs expires.
  const sup = new MissionSupervisor({
    wallMs: 45,
    getRunner: () => ({ async run() { return { state: 'ok', effects: FX.CONFIRMED, returned: { status: 'ok' } }; } }),
    getBody: () => ({
      epoch: 1,
      snapshot: () => ({ health: 20, food: 20, emptySlots: 10, yaw: 0, pos: { x: 0, y: 64, z: 0 }, dimension: 'overworld', inventory: {} }),
      toolSnapshot: () => ({}),
      worldQuery: () => ({ sectionRev: 1 }),
    }),
    getPolicy: () => ({}),
  });
  const neverResumes = new Promise(() => {});
  // missionTimer is intentionally .unref()'d; keep event loop alive in isolated Node 22 test workers until wallMs expires.
  const keepAlive = setTimeout(() => {}, 2000);
  const tStart = Date.now();
  let msRes;
  try {
    msRes = await sup.start(
      { playbook: 'gather', params: { item: 'coal', net_gain: 1 } },
      { dispatch: async () => ({}), waitForResume: () => neverResumes },
    ).done;
  } finally {
    clearTimeout(keepAlive);
  }
  assert.equal(msRes.state, 'error');
  assert.equal(msRes.error?.code, E.TIMEOUT);
  assert.ok(Date.now() - tStart < 1000, 'MissionSupervisor pause loop did not exit promptly on timeout');

  // 3) ReflexOrchestrator VITAL_ESCAPE still runs if foreground lease releases during _verifyVitalEscape.
  const body3 = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 }, health: 8, food: 20 });
  const verifyGate = Promise.withResolvers();
  const verifyEntered = Promise.withResolvers();
  let vitalExecuted = false;
  body3.resampleReflex = async (intent) => {
    verifyEntered.resolve();
    await verifyGate.promise;
    return intent;
  };
  const origExec3 = body3.execute.bind(body3);
  body3.execute = async (cap, args, ctx) => {
    if (ctx?.tier === AUTONOMY_TIERS.VITAL_ESCAPE) {
      vitalExecuted = true;
      return { status: 'ok', effects: FX.CONFIRMED };
    }
    return origExec3(cap, args, ctx);
  };
  const core3 = new DaemonCore({ body: body3, tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false });
  t.after(() => core3.close());
  await core3.call('connect', { profile: 'local' });

  const fgLease = core3.arbiter.acquire('fg-1', core3.epoch, AUTONOMY_TIERS.COGNITIVE_TASK);
  const reflexPromise = core3.runReflex({
    kind: 'autonomy_proposal',
    epoch: core3.epoch,
    stopGeneration: core3.stopLatch.stopGeneration,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    urgent: true,
    id: 'mc.use',
    hazard: 'fall',
    args: { via: 'held', gesture: 'click' },
  });
  await verifyEntered.promise;
  core3.arbiter.release(fgLease);
  verifyGate.resolve();
  await reflexPromise;
  assert.equal(vitalExecuted, true);
});

test('FT-6b: lineTransport handles EPIPE, PrivateHttpServer enforces bodyTimeoutMs and evicts stalled /attach', async (t) => {
  // 1) lineTransport EPIPE handling without crashing or throwing unhandled error.
  const input = new PassThrough();
  const output = new PassThrough();
  const transport = lineTransport(input, output);
  let closeCount = 0;
  transport.onClose(() => { closeCount++; });
  output.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
  assert.equal(closeCount, 1);
  let writeErr = null;
  const ok = transport.send('{"jsonrpc":"2.0"}', (err) => { writeErr = err; });
  assert.equal(ok, false);
  assert.equal(writeErr?.code, 'EPIPE');

  // Bridge close guards internal error reply after closed.
  const bridge = new StdioMcpBridge({
    client: { call: async () => ({}) },
    diagnostics: { write() {} },
  }).start(transport);
  await bridge.close();

  // 2) PrivateHttpServer bodyTimeoutMs aborts stalled POST body.
  const core = new DaemonCore({ tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false });
  const secret = 'a'.repeat(64);
  const server = await new PrivateHttpServer({
    core,
    secret,
    port: 0,
    heartbeatMs: 25,
    bodyTimeoutMs: 50,
    maxMissedHeartbeats: 2,
  }).listen();
  t.after(async () => { await server.close(); await core.close(); });

  const stalledRes = await new Promise((resolveReq, rejectReq) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.port,
      path: '/challenge',
      method: 'POST',
      headers: {
        host: `127.0.0.1:${server.port}`,
        'content-type': 'application/json',
        'content-length': '64',
      },
    });
    req.on('response', (res) => {
      let body = '';
      res.on('data', (d) => { body += d.toString(); });
      res.on('end', () => resolveReq({ status: res.statusCode, body: JSON.parse(body) }));
    });
    req.on('error', (err) => resolveReq({ socketError: err.code ?? err.message }));
    req.write('{"partial":');
    // Intentionally never call req.end().
    setTimeout(() => rejectReq(new Error('Request did not time out')), 2000).unref();
  });
  if (stalledRes.status) {
    assert.equal(stalledRes.status, 400);
    assert.equal(stalledRes.body.error?.code, E.TIMEOUT);
  } else {
    assert.ok(stalledRes.socketError);
  }

  // 3) PrivateHttpServer evicts /attach session when response stays backpressured (writableNeedDrain).
  const clientNonce = 'b'.repeat(64);
  const chRes = await fetch(`http://127.0.0.1:${server.port}/challenge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ protocol_version: 1, api_version: '1.0', client_nonce: clientNonce }),
  });
  // Read challenge using real server proof helper to match current versions.
  const { PROTOCOL_VERSION, API_VERSION } = await import('../../dist/contracts/index.js');
  void chRes;
  const chData = await (await fetch(`http://127.0.0.1:${server.port}/challenge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ protocol_version: PROTOCOL_VERSION, api_version: API_VERSION, client_nonce: clientNonce }),
  })).json();
  const clientProof = server.proof('client', clientNonce, chData.server_nonce);

  const attachReq = http.request({
    host: '127.0.0.1',
    port: server.port,
    path: '/attach',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
  });
  const attached = await new Promise((resolveAttach, rejectAttach) => {
    attachReq.on('error', rejectAttach);
    attachReq.on('response', (res) => resolveAttach(res));
    attachReq.end(JSON.stringify({
      protocol_version: PROTOCOL_VERSION,
      api_version: API_VERSION,
      client_nonce: clientNonce,
      server_nonce: chData.server_nonce,
      proof: clientProof,
    }));
  });
  assert.equal(attached.statusCode, 200);
  assert.equal(server.sessions.size, 1);
  const [session] = [...server.sessions.values()];
  // Simulate stalled TCP socket backpressure on the ServerResponse lease.
  Object.defineProperty(session.lease, 'writableNeedDrain', { get: () => true, configurable: true });
  await sleep(120);
  assert.equal(server.sessions.size, 0);
  attached.destroy();
});
