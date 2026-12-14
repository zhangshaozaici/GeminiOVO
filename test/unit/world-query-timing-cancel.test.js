import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');

import { ERROR_CODES as E } from '#dist/contracts/index.js';
import { MineflayerAdapter } from '#dist/body/mineflayer-adapter.js';
import { MineflayerDriver } from '#dist/body/mineflayer-driver.js';
import { clusterMatches, clusterMatchesAsync } from '#dist/body/world-query/cluster-search.js';
import { WorldQuery } from '#dist/body/world-query/index.js';
import { ActionArbiter } from '#dist/daemon/action-arbiter.js';

const SCAN_CELLS = 7208;
const TOTAL_CALLS = SCAN_CELLS + SCAN_CELLS * 6;

function busySpinMs(targetMs) {
  const start = performance.now();
  while (performance.now() - start < targetMs) { /* clock-relative CPU spin */ }
  return performance.now() - start;
}

function makeSolidColumn(blockName, onlySectionIdx = null) {
  const solidState = mcData.blocksByName[blockName].defaultState;
  const airState = mcData.blocksByName.air.defaultState;
  return {
    minY: -64,
    worldHeight: 384,
    sections: Array.from({ length: 24 }, (_, idx) => ({
      data: { value: onlySectionIdx === null || idx === onlySectionIdx ? solidState : airState },
    })),
  };
}

function makeLoadedWorldHarness({ columnsFn, isCellUncertain = null, origin = { x: 8, y: 72, z: 8 }, dimension = 'overworld' }) {
  const adapter = new MineflayerAdapter();
  adapter.epoch = 1;
  const arbiter = new ActionArbiter(adapter);
  const lease = arbiter.acquire('query-timing-test', 1);
  const remembered = [];
  const bot = {
    entity: { position: { ...origin } },
    game: { minY: -64, height: 384, dimension },
    registry: mcData,
    world: { getColumn: columnsFn },
  };
  const query = new WorldQuery({
    bot,
    mcData,
    ...(isCellUncertain ? { isCellUncertain } : {}),
    getEpoch: () => adapter.epoch,
    getDimension: () => bot.game.dimension,
  });
  adapter.driver = {
    epoch: 1,
    stopControls: () => true,
    session: {
      bot,
      tactical: { rememberTargets: (matches, pos) => remembered.push({ matches, pos }) },
    },
    worldQuery: query,
    findBlocksAsync: MineflayerDriver.prototype.findBlocksAsync,
  };
  return { adapter, arbiter, lease, bot, query, remembered };
}

test('Ticket #33: dense query timing covers setup, exposure picking yields, final slice, and separates waitMs from computeMs', async () => {
  const stoneCol = makeSolidColumn('stone');
  let uncertainCalls = 0;
  let finalSliceInjectedMs = 0;
  let sawYieldDuringExposurePick = false;
  let pulseTurn = 0;
  let exposurePickFirstTurn = null;

  const { adapter, arbiter, lease, query } = makeLoadedWorldHarness({
    columnsFn: () => stoneCol,
    isCellUncertain: () => {
      uncertainCalls++;
      if (uncertainCalls === SCAN_CELLS + 1) exposurePickFirstTurn = pulseTurn;
      if (uncertainCalls > SCAN_CELLS && exposurePickFirstTurn !== null && pulseTurn > exposurePickFirstTurn) {
        sawYieldDuringExposurePick = true;
      }
      if (uncertainCalls === SCAN_CELLS + 1024) busySpinMs(6);
      if (uncertainCalls === TOTAL_CALLS) finalSliceInjectedMs = busySpinMs(14);
      return false;
    },
  });
  // Warm registry tables once before measuring steady-state slice separation
  query.findBlocksSync({ name: 'stone', radius: 1, limit: 1 });
  uncertainCalls = 0;

  let externalWaitInjectedMs = 0;
  let done = false;
  function pulse() {
    if (done) return;
    pulseTurn++;
    if (pulseTurn === 2 && externalWaitInjectedMs === 0) externalWaitInjectedMs = busySpinMs(25);
    setImmediate(pulse);
  }
  setImmediate(pulse);

  const wallStart = performance.now();
  const res = await arbiter.execute(lease, false, (ctx) =>
    adapter.execute('mc.find', { kind: 'blocks', name: 'stone', radius: 12, limit: 16, cluster: true }, ctx),
  );
  const extWallMs = performance.now() - wallStart;
  done = true;

  assert.equal(res[0]?.count, SCAN_CELLS);
  assert.equal(uncertainCalls, TOTAL_CALLS, 'test fixture must exercise full scan + 6-face exposure pick');
  assert.equal(sawYieldDuringExposurePick, true, 'exposure picking over 7208-block dense cluster must yield cooperatively');

  const cov = res.coverage;
  assert.equal(typeof cov?.maxSyncSliceMs, 'number');
  assert.equal(typeof cov?.yieldCount, 'number');
  assert.equal(typeof cov?.computeMs, 'number');
  assert.equal(typeof cov?.waitMs, 'number');
  assert.ok(cov.yieldCount >= 2, `dense cluster must yield across scan + finalize, got ${cov.yieldCount}`);
  assert.ok(cov.computeMs >= cov.maxSyncSliceMs - 0.002, `computeMs (${cov.computeMs}) >= maxSyncSliceMs (${cov.maxSyncSliceMs})`);
  assert.ok(cov.maxSyncSliceMs >= finalSliceInjectedMs * 0.8, `final slice (${finalSliceInjectedMs.toFixed(2)}ms) must settle into maxSyncSliceMs (${cov.maxSyncSliceMs}ms)`);
  assert.ok(cov.waitMs >= externalWaitInjectedMs * 0.7, `external wait (${externalWaitInjectedMs.toFixed(2)}ms) must settle into waitMs (${cov.waitMs}ms)`);
  assert.ok(
    cov.computeMs <= extWallMs - externalWaitInjectedMs * 0.6,
    `external wait (${externalWaitInjectedMs.toFixed(2)}ms) must be excluded from computeMs (${cov.computeMs}ms, extWall=${extWallMs.toFixed(2)}ms)`,
  );
});

test('Ticket #33: cancel, epoch bump, and dimension switch during clustering, exposure picking, and pre-return reject stale results', async () => {
  const stoneCol = makeSolidColumn('stone');
  const scenarios = [
    { stage: 'mid-cluster', kind: 'cancel', expectedCode: E.INTERRUPTED },
    { stage: 'mid-cluster', kind: 'epoch', expectedCode: E.EPOCH_STALE },
    { stage: 'mid-cluster', kind: 'dimension', expectedCode: E.EPOCH_STALE },
    { stage: 'mid-pick', kind: 'cancel', expectedCode: E.INTERRUPTED },
    { stage: 'mid-pick', kind: 'epoch', expectedCode: E.EPOCH_STALE },
    { stage: 'mid-pick', kind: 'dimension', expectedCode: E.EPOCH_STALE },
    { stage: 'pre-return', kind: 'cancel', expectedCode: E.INTERRUPTED },
    { stage: 'pre-return', kind: 'epoch', expectedCode: E.EPOCH_STALE },
    { stage: 'pre-return', kind: 'dimension', expectedCode: E.EPOCH_STALE },
  ];

  for (const sc of scenarios) {
    let calls = 0;
    let triggered = false;
    let done = false;
    let triggerFn = null;
    let revokePromise = null;

    const { adapter, arbiter, lease, bot, remembered } = makeLoadedWorldHarness({
      columnsFn: () => stoneCol,
      isCellUncertain: () => {
        calls++;
        if (sc.stage === 'mid-pick' && !triggered && calls === SCAN_CELLS + 1024) {
          busySpinMs(6);
          triggered = true;
          triggerFn();
        }
        if (sc.stage === 'pre-return' && !triggered && calls === TOTAL_CALLS) {
          triggered = true;
          triggerFn();
        }
        return false;
      },
    });

    triggerFn = () => {
      if (sc.kind === 'cancel') revokePromise = arbiter.revoke(lease, 'stopped');
      else if (sc.kind === 'epoch') { adapter.epoch = 2; adapter.driver.epoch = 2; }
      else if (sc.kind === 'dimension') bot.game.dimension = 'the_nether';
    };

    if (sc.stage === 'mid-cluster') {
      const watch = () => {
        if (done) return;
        if (!triggered && calls >= SCAN_CELLS) {
          triggered = true;
          triggerFn();
          return;
        }
        setImmediate(watch);
      };
      setImmediate(watch);
    }

    await assert.rejects(
      () => arbiter.execute(lease, false, (ctx) =>
        adapter.execute('mc.find', { kind: 'blocks', name: 'stone', radius: 12, limit: 16, cluster: true }, ctx),
      ),
      (err) => {
        assert.equal(err?.code, sc.expectedCode, `${sc.stage}/${sc.kind} expected ${sc.expectedCode}, got ${err?.code}`);
        return true;
      },
    );
    done = true;
    if (revokePromise) await revokePromise;

    assert.equal(triggered, true, `${sc.stage}/${sc.kind} trigger must fire`);
    assert.equal(remembered.length, 0, `${sc.stage}/${sc.kind} must not populate tactical.rememberTargets`);
    if (sc.stage === 'mid-cluster' || sc.stage === 'mid-pick') {
      assert.ok(calls < TOTAL_CALLS, `${sc.stage}/${sc.kind} must abort before completing all ${TOTAL_CALLS} checks (stopped at ${calls})`);
    }
  }

  // Non-cluster tagExposureMatchesAsync abort + default WorldQuery getDimension() switch
  let tagCalls = 0;
  let abortedInTag = false;
  const ac = new AbortController();
  const botDefaultDim = {
    entity: { position: { x: 8, y: 72, z: 8 } },
    game: { minY: -64, height: 384, dimension: 'overworld' },
    registry: mcData,
    world: { getColumn: () => stoneCol },
  };
  const wqNonCluster = new WorldQuery({
    bot: botDefaultDim,
    mcData,
    isCellUncertain: () => {
      tagCalls++;
      if (tagCalls === SCAN_CELLS + 64) {
        busySpinMs(2);
        abortedInTag = true;
        ac.abort();
      }
      return false;
    },
  });
  await assert.rejects(
    () => wqNonCluster.findBlocks({ name: 'stone', radius: 12, limit: 5000, cluster: false, yieldBudgetMs: 0.5 }, { signal: ac.signal }),
    (err) => err?.code === E.INTERRUPTED,
  );
  assert.equal(abortedInTag, true);
  assert.ok(tagCalls < SCAN_CELLS + 5000 * 6);

  let dimCalls = 0;
  let switchedDim = false;
  const wqDefaultDim = new WorldQuery({
    bot: botDefaultDim,
    mcData,
    isCellUncertain: () => {
      dimCalls++;
      if (dimCalls === SCAN_CELLS + 128) {
        busySpinMs(2);
        switchedDim = true;
        botDefaultDim.game.dimension = 'the_end';
      }
      return false;
    },
  });
  await assert.rejects(
    () => wqDefaultDim.findBlocks({ name: 'stone', radius: 12, limit: 16, cluster: true, yieldBudgetMs: 0.5 }),
    (err) => err?.code === E.EPOCH_STALE,
  );
  assert.equal(switchedDim, true);
});

test('Ticket #33: async findBlocks matches findBlocksSync across dense, islands, sparse, skipped-sections, and string-key clustering without leaking debug fields', async () => {
  const stoneId = mcData.blocksByName.stone.defaultState;
  const oreId = mcData.blocksByName.iron_ore.defaultState;
  const waterId = mcData.blocksByName.water.defaultState;
  const airId = mcData.blocksByName.air.defaultState;

  const assertParity = async (label, bot, opts, { expectYields = false, expectTruncated = null } = {}) => {
    const syncRes = new WorldQuery({ bot, mcData }).findBlocksSync(opts);
    assert.equal(Array.isArray(syncRes), true, `${label}: findBlocksSync must return Array`);
    assert.equal(typeof syncRes.then, 'undefined', `${label}: findBlocksSync must stay synchronous`);
    assert.equal(syncRes.coverage?.maxSyncSliceMs, undefined);
    assert.equal(syncRes.coverage?.yieldCount, undefined);
    assert.equal(syncRes.coverage?.computeMs, undefined);
    assert.equal(syncRes.coverage?.waitMs, undefined);

    const asyncRes = await new WorldQuery({ bot, mcData }).findBlocks({ ...opts, yieldBudgetMs: 0.5, yieldSections: 2 });
    assert.equal(JSON.stringify(asyncRes), JSON.stringify(syncRes), `${label}: serialized public output must match sync`);
    assert.deepEqual(Object.keys(asyncRes), Object.keys(syncRes), `${label}: enumerable keys must match sync`);
    assert.equal(Boolean(asyncRes.truncated), Boolean(syncRes.truncated), `${label}: truncated flag must match sync`);
    if (expectTruncated !== null) assert.equal(Boolean(asyncRes.truncated), expectTruncated, `${label}: truncated=${expectTruncated}`);

    assert.equal(Object.prototype.propertyIsEnumerable.call(asyncRes, 'coverage'), false, `${label}: coverage must be non-enumerable`);
    const { sectionsTotal, sectionsLoaded, sectionsUnloaded, uncertainSkipped, ratio } = asyncRes.coverage;
    assert.deepEqual({ sectionsTotal, sectionsLoaded, sectionsUnloaded, uncertainSkipped, ratio }, syncRes.coverage);
    assert.equal(typeof asyncRes.coverage.maxSyncSliceMs, 'number');
    assert.equal(typeof asyncRes.coverage.yieldCount, 'number');
    assert.equal(typeof asyncRes.coverage.computeMs, 'number');
    assert.equal(typeof asyncRes.coverage.waitMs, 'number');
    assert.ok(asyncRes.coverage.computeMs >= asyncRes.coverage.maxSyncSliceMs - 0.002);
    if (expectYields) assert.ok(asyncRes.coverage.yieldCount >= 1, `${label}: expected yields >= 1`);
    return { syncRes, asyncRes };
  };

  // 1. Loaded dense terrain
  const denseCol = makeSolidColumn('stone');
  const denseBot = {
    entity: { position: { x: 8, y: 72, z: 8 } },
    game: { minY: -64, height: 384, dimension: 'overworld' },
    registry: mcData,
    world: { getColumn: () => denseCol },
  };
  await assertParity('dense-cluster', denseBot, { name: 'stone', radius: 12, limit: 16, cluster: true }, { expectYields: true, expectTruncated: false });
  await assertParity('dense-flat-early-exit', denseBot, { name: 'stone', radius: 12, limit: 40, cluster: false });
  await assertParity('dense-flat-large', denseBot, { name: 'stone', radius: 12, limit: 5000, cluster: false }, { expectYields: true });

  // 2. Loaded islands terrain (early-exit non-truncated + truncated multi-island)
  const islandCol = makeSolidColumn('stone', 8);
  const airCol = makeSolidColumn('air');
  const islandsBot = {
    entity: { position: { x: 8, y: 72, z: 8 } },
    game: { minY: -64, height: 384, dimension: 'overworld' },
    registry: mcData,
    world: { getColumn: (cx, cz) => (cx % 2 === 0 && cz % 2 === 0 ? islandCol : airCol) },
  };
  const { asyncRes: islandsOne } = await assertParity('islands-early-exit', islandsBot, { name: 'stone', radius: 40, limit: 1, cluster: true }, { expectYields: true, expectTruncated: false });
  assert.equal(islandsOne[0]?.count, 4096);
  const { asyncRes: islandsTrunc } = await assertParity('islands-truncated', islandsBot, { name: 'stone', radius: 40, limit: 4, cluster: true }, { expectYields: true, expectTruncated: true });
  assert.ok(islandsTrunc.length >= 2 && islandsTrunc[0].truncated === true);

  // 3. Loaded sparse terrain with dry + water-adjacent + water-above ore cells
  const sparseSection = {
    palette: [airId, stoneId, oreId, waterId],
    data: {
      palette: [airId, stoneId, oreId, waterId],
      get: (idx) => {
        const lx = idx & 15, lz = (idx >> 4) & 15, ly = (idx >> 8) & 15;
        if (lx === 4 && ly === 8 && lz === 4) return oreId;
        if (lx === 4 && ly === 9 && lz === 4) return waterId;
        if (lx === 4 && ly === 8 && lz === 5) return oreId;
        if (lx === 4 && ly === 9 && lz === 5) return airId;
        if (lx === 10 && ly === 8 && lz === 10) return oreId;
        if (lx === 10 && ly === 8 && lz === 11) return waterId;
        if (lx === 10 && ly === 9 && lz === 10) return airId;
        return ly <= 8 ? stoneId : airId;
      },
    },
  };
  const sparseCol = {
    minY: -64,
    worldHeight: 384,
    sections: Array.from({ length: 24 }, (_, idx) => (idx === 8 ? sparseSection : { data: { value: airId } })),
  };
  const sparseBot = {
    entity: { position: { x: 8, y: 72, z: 8 } },
    game: { minY: -64, height: 384, dimension: 'overworld' },
    registry: mcData,
    world: { getColumn: (cx, cz) => (cx === 0 && cz === 0 ? sparseCol : airCol) },
  };
  const { asyncRes: sparseCluster } = await assertParity('sparse-cluster', sparseBot, { name: 'iron_ore', radius: 40, limit: 4, cluster: true }, { expectTruncated: false });
  assert.equal(sparseCluster.length, 2);
  const dryPicked = sparseCluster.find((c) => c.samplePos.x === 4);
  assert.equal(dryPicked?.samplePos.z, 5);
  assert.equal(dryPicked?.exposure, 'open_air');
  assert.equal(dryPicked?.waterAdjacent, false);
  const wetAdj = sparseCluster.find((c) => c.samplePos.x === 10);
  assert.equal(wetAdj?.waterAdjacent, true);
  assert.equal(wetAdj?.waterAbove, false);
  await assertParity('sparse-open-air', sparseBot, { name: 'iron_ore', radius: 24, limit: 8, exposedOnly: 'open_air', cluster: false });

  // 4. Skipped-sections terrain
  const skippedBot = {
    entity: { position: { x: 8, y: 72, z: 8 } },
    game: { minY: -64, height: 384, dimension: 'overworld' },
    registry: mcData,
    world: { getColumn: (cx, cz) => (cx === 0 && cz === 0 ? sparseCol : null) },
  };
  const { asyncRes: skippedRes } = await assertParity('skipped-sections', skippedBot, { name: 'iron_ore', radius: 48, limit: 4, cluster: true }, { expectYields: true });
  assert.ok(skippedRes.coverage.sectionsUnloaded > 0);

  // 5. String-key fallback parity in clusterMatches vs clusterMatchesAsync
  const farMatches = [
    { block: 'iron_ore', pos: { x: 70000, y: 64, z: 0 }, distance: 70000 },
    { block: 'iron_ore', pos: { x: 70001, y: 64, z: 0 }, distance: 70001 },
    { block: 'iron_ore', pos: { x: 70010, y: 64, z: 0 }, distance: 70010 },
  ];
  assert.deepEqual(
    await clusterMatchesAsync(farMatches, { x: 0, y: 64, z: 0 }, 4, { truncated: false, yieldBudgetMs: 0.5 }),
    clusterMatches(farMatches, { x: 0, y: 64, z: 0 }, 4, { truncated: false }),
  );
});
