import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');

import { ERROR_CODES as E } from '#dist/contracts/index.js';
import { MineflayerAdapter } from '#dist/body/mineflayer-adapter.js';
import { MineflayerDriver } from '#dist/body/mineflayer-driver.js';
import { clusterMatches, clusterMatchesAsync } from '#dist/body/world-query/cluster-search.js';
import { makeClusterDryPicker, makeClusterDryPickerWalk } from '#dist/body/world-query/exposure-filter.js';
import { WorldQuery, getRegistryTables } from '#dist/body/world-query/index.js';
import { ActionArbiter } from '#dist/daemon/action-arbiter.js';

const stoneId = mcData.blocksByName.stone.defaultState;
const airId = mcData.blocksByName.air.defaultState;
const ironOreId = mcData.blocksByName.iron_ore.defaultState;
const coalOreId = mcData.blocksByName.coal_ore.defaultState;
const waterId = mcData.blocksByName.water.defaultState;

function makeSolidColumn(stateId, onlySectionIdx = null) {
  return {
    minY: -64, worldHeight: 384,
    sections: Array.from({ length: 24 }, (_, idx) => ({
      data: { value: onlySectionIdx === null || idx === onlySectionIdx ? stateId : airId },
    })),
  };
}

function makeSparseSection(fn) {
  const palette = [airId, stoneId, ironOreId, coalOreId, waterId];
  return { palette, data: { palette, get: (idx) => fn(idx & 15, (idx >> 8) & 15, (idx >> 4) & 15) } };
}

function makeSingleSectionCol(sec, fillId = stoneId) {
  return {
    minY: -64, worldHeight: 384,
    sections: Array.from({ length: 24 }, (_, idx) => (idx === 8 ? sec : { data: { value: fillId } })),
  };
}

function makeBot(getColumn, origin = { x: 8, y: 72, z: 8 }, dimension = 'overworld') {
  return {
    entity: { position: { ...origin } },
    game: { minY: -64, height: 384, dimension },
    registry: mcData,
    world: { getColumn },
  };
}

function makeHarness({ columnsFn, isCellUncertain = null, origin = { x: 8, y: 72, z: 8 }, dimension = 'overworld' }) {
  const adapter = new MineflayerAdapter();
  adapter.epoch = 1;
  const arbiter = new ActionArbiter(adapter);
  const lease = arbiter.acquire('ticket34-test', 1);
  const remembered = [];
  const bot = makeBot(columnsFn, origin, dimension);
  const query = new WorldQuery({
    bot, mcData, ...(isCellUncertain ? { isCellUncertain } : {}),
    getEpoch: () => adapter.epoch, getDimension: () => bot.game.dimension,
  });
  adapter.driver = {
    epoch: 1, stopControls: () => true,
    session: { bot, tactical: { rememberTargets: (matches, pos) => remembered.push({ matches, pos }) } },
    worldQuery: query, findBlocksAsync: MineflayerDriver.prototype.findBlocksAsync,
  };
  return { adapter, arbiter, lease, bot, query, remembered };
}

function extractExactSnapshot(res) {
  const cov = res.coverage;
  return {
    json: JSON.stringify(res),
    keys: Object.keys(res),
    truncated: Boolean(res.truncated),
    truncatedEnumerable: Object.prototype.propertyIsEnumerable.call(res, 'truncated'),
    coverageEnumerable: Object.prototype.propertyIsEnumerable.call(res, 'coverage'),
    coverage: {
      sectionsTotal: cov?.sectionsTotal,
      sectionsLoaded: cov?.sectionsLoaded,
      sectionsUnloaded: cov?.sectionsUnloaded,
      uncertainSkipped: cov?.uncertainSkipped,
      ratio: cov?.ratio,
    },
  };
}

/**
 * Independent brute-force reference: runs WorldQuery.findBlocksSync with
 * early-exit clustering disabled so the full scan runs to completion.
 * Note: coverage.sectionsLoaded can legitimately differ from early-exit, so
 * we compare the full result set + truncation flag against brute-force, AND
 * compare sync vs async including exact coverage.
 */
function runBruteForceNoEarlyExit(bot, opts, isCellUncertain = null) {
  const q = new WorldQuery({ bot, mcData, ...(isCellUncertain ? { isCellUncertain } : {}) });
  q._canEarlyExitClusters = () => false;
  return q.findBlocksSync(opts);
}

test('Ticket #34: early-exit clustering yields cooperatively and aborts on cancel, epoch bump, and dimension switch before scan finishes', async (t) => {
  const stoneCol = makeSolidColumn(stoneId);

  // 1) Warm-up & sanity check on dense-r20-l1 (8192 cap with heap replacements)
  const { adapter, arbiter, lease } = makeHarness({ columnsFn: () => stoneCol });
  const warmRes = await arbiter.execute(lease, false, (ctx) =>
    adapter.execute('mc.find', { kind: 'blocks', name: 'stone', radius: 20, limit: 1, cluster: true }, ctx),
  );
  assert.equal(warmRes.length, 1);
  assert.equal(warmRes[0].count, 8192);
  assert.equal(Boolean(warmRes.truncated), true);

  // 2) Trigger cancel / epoch / dimension strictly MID early-exit clustering:
  //    Section 0 of radius=20 solid stone scans exactly 4096 cells; then Section 1 invokes
  //    shouldEarlyExitClustersAsync on those 4096 matches. A deterministic virtual clock
  //    scoped to each run guarantees cooperative yields INSIDE walkClusterGroups regardless
  //    of CPU speed, and observing >= 2 event-loop turns while uncertainCalls stays frozen
  //    at 4096 proves cooperative yielding + mid-cluster abort before Section 1 scans a block.
  for (const sc of [
    { kind: 'cancel', expectedCode: E.INTERRUPTED },
    { kind: 'epoch', expectedCode: E.EPOCH_STALE },
    { kind: 'dimension', expectedCode: E.EPOCH_STALE },
  ]) {
    let uncertainCalls = 0;
    let frozenTurnsAt4096 = 0;
    let triggered = false;
    let revokePromise = null;
    let triggerFn = null;

    const h = makeHarness({
      columnsFn: () => stoneCol,
      isCellUncertain: () => {
        uncertainCalls++;
        return false;
      },
    });
    // Warm registry tables so setup does not stall before section 0
    h.query.findBlocksSync({ name: 'stone', radius: 1, limit: 1 });
    uncertainCalls = 0;

    triggerFn = () => {
      if (sc.kind === 'cancel') revokePromise = h.arbiter.revoke(h.lease, 'stopped');
      else if (sc.kind === 'epoch') { h.adapter.epoch = 2; h.adapter.driver.epoch = 2; }
      else if (sc.kind === 'dimension') h.bot.game.dimension = 'the_nether';
    };

    let done = false;
    const watch = () => {
      if (done) return;
      if (uncertainCalls === 4096) {
        frozenTurnsAt4096++;
        if (!triggered && frozenTurnsAt4096 >= 2) {
          triggered = true;
          triggerFn();
          return;
        }
      }
      setImmediate(watch);
    };
    setImmediate(watch);

    let virtualNow = 100;
    const nowMock = t.mock.method(performance, 'now', () => {
      if (uncertainCalls === 4096) virtualNow += 0.25;
      return virtualNow;
    });
    try {
      await assert.rejects(
        () => h.arbiter.execute(h.lease, false, (ctx) =>
          h.query.findBlocks({ name: 'stone', radius: 20, limit: 1, cluster: true, yieldBudgetMs: 0.5, yieldSections: 24 }, ctx),
        ),
        (err) => {
          assert.equal(err?.code, sc.expectedCode, `early-exit ${sc.kind}: expected ${sc.expectedCode}, got ${err?.code}`);
          return true;
        },
      );
    } finally {
      nowMock.mock.restore();
      done = true;
      if (revokePromise) await revokePromise;
    }

    assert.equal(triggered, true, `early-exit ${sc.kind}: must yield cooperatively during early-exit clustering (frozenTurns=${frozenTurnsAt4096}, calls=${uncertainCalls})`);
    assert.equal(uncertainCalls, 4096, `early-exit ${sc.kind}: must abort mid-early-exit before scanning section 1 (calls=${uncertainCalls})`);
    assert.equal(h.remembered.length, 0);
  }
});

test('Ticket #34: exact semantic equivalence (order, center, sample, count, distance, exposure, truncated, coverage) across dense, islands, sparse, and counter-examples', async () => {
  const stoneCol = makeSolidColumn(stoneId);
  const islandCol = makeSolidColumn(stoneId, 8);
  const airCol = makeSolidColumn(airId);
  const sparseSingleCol = {
    minY: -64,
    worldHeight: 384,
    sections: Array.from({ length: 24 }, (_, idx) => (idx === 8
      ? { get: (p) => (p.x === 8 && p.y === 8 && p.z === 8 ? stoneId : airId) }
      : { data: { value: airId } })),
  };

  const assertExactParity = async (label, bot, opts, { isCellUncertain = null, compareBruteForce = true } = {}) => {
    const syncRes = new WorldQuery({ bot, mcData, ...(isCellUncertain ? { isCellUncertain } : {}) }).findBlocksSync(opts);
    const asyncRes = await new WorldQuery({ bot, mcData, ...(isCellUncertain ? { isCellUncertain } : {}) }).findBlocks({
      ...opts,
      yieldBudgetMs: 0.5,
      yieldSections: 4,
    });
    const syncSnap = extractExactSnapshot(syncRes);
    const asyncSnap = extractExactSnapshot(asyncRes);
    assert.deepEqual(asyncSnap, syncSnap, `${label}: async must match sync on all fields, truncated, and coverage`);

    if (compareBruteForce) {
      const bfRes = runBruteForceNoEarlyExit(bot, opts, isCellUncertain);
      assert.equal(JSON.stringify(syncRes), JSON.stringify(bfRes), `${label}: must match brute-force no-early-exit result`);
      assert.equal(Boolean(syncRes.truncated), Boolean(bfRes.truncated), `${label}: truncated flag must match brute-force`);
    }
    return { syncRes, asyncRes };
  };

  // 1. Dense connected cluster (non-truncated) & dense truncated with replacements
  const denseBot = makeBot(() => stoneCol);
  await assertExactParity('dense-r12-l16', denseBot, { name: 'stone', radius: 12, limit: 16, cluster: true });
  await assertExactParity('dense-r20-l1-replacements', denseBot, { name: 'stone', radius: 20, limit: 1, cluster: true });

  // 2. Separated islands (limit=1 early-exit non-truncated; limit=4 truncated with replacements)
  const islandsBot = makeBot((cx, cz) => (cx % 2 === 0 && cz % 2 === 0 ? islandCol : airCol));
  const { asyncRes: isl1 } = await assertExactParity('islands-l1', islandsBot, { name: 'stone', radius: 40, limit: 1, cluster: true }, { compareBruteForce: false });
  assert.equal(isl1.length, 1);
  assert.equal(isl1[0].count, 4096);
  assert.equal(Boolean(isl1.truncated), false, 'islands-l1 must stay non-truncated via valid early-exit');
  await assertExactParity('islands-l4', islandsBot, { name: 'stone', radius: 40, limit: 4, cluster: true });

  // 3. Sparse single point
  const sparseBot = makeBot((cx, cz) => (cx === 0 && cz === 0 ? sparseSingleCol : airCol));
  const { asyncRes: sp1 } = await assertExactParity('sparse-single', sparseBot, { name: 'stone', radius: 40, limit: 1, cluster: true });
  assert.equal(sp1.length, 1);
  assert.equal(sp1[0].count, 1);

  // 4. Counter-example: Equal-distance ties (origin at (8.5,72.5,8.5), symmetric blocks at exact distance 2 and 4)
  const tieCol = makeSingleSectionCol(makeSparseSection((lx, ly, lz) => {
    if (ly === 8 && lz === 8 && lx >= 6 && lx <= 10) return ironOreId;
    if (ly === 8 && lx === 8 && lz >= 6 && lz <= 10) return ironOreId;
    if ((lx === 6 || lx === 10) && ly === 9 && lz === 8) return airId;
    if (lx === 8 && ly === 9 && lz === 6) return airId;
    if (lx === 8 && ly === 8 && lz === 5) return waterId;
    if (lx === 8 && ly === 9 && lz === 10) return waterId;
    if (lx === 8 && ly === 8 && lz === 11) return airId;
    if (lx === 4 && ly === 8 && lz === 8) return ironOreId;
    if (lx === 12 && ly === 8 && lz === 8) return coalOreId;
    if ((lx === 4 || lx === 12) && ly === 9 && lz === 8) return airId;
    return stoneId;
  }), stoneId);
  const tieBot = makeBot((cx, cz) => (cx === 0 && cz === 0 ? tieCol : airCol), { x: 8.5, y: 72.5, z: 8.5 });
  const { asyncRes: tieRes } = await assertExactParity(
    'equal-distance-ties', tieBot, { names: ['iron_ore', 'coal_ore'], radius: 24, limit: 4, cluster: true },
  );
  assert.equal(tieRes.length, 3);
  assert.deepEqual(tieRes[0].samplePos, { x: 6, y: 72, z: 8 }, 'tier-0 equal-distance tie must pick smaller x=6 over x=10');
  assert.equal(tieRes[0].exposure, 'open_air');
  assert.equal(tieRes[0].waterAdjacent, false);
  assert.equal(tieRes[1].block, 'iron_ore');
  assert.deepEqual(tieRes[1].samplePos, { x: 4, y: 72, z: 8 });
  assert.equal(tieRes[2].block, 'coal_ore');
  assert.deepEqual(tieRes[2].samplePos, { x: 12, y: 72, z: 8 });

  // 5. Counter-example: Missing / unloaded sections adjacent to target blocks
  const borderCol = makeSingleSectionCol(makeSparseSection((lx, ly, lz) => {
    if ((lx === 15 || lx === 14) && ly === 8 && lz === 8) return ironOreId;
    if (lx === 14 && ly === 9 && lz === 8) return airId;
    return stoneId;
  }), stoneId);
  const missingBot = makeBot((cx, cz) => (cx === 0 && cz === 0 ? borderCol : null), { x: 15.5, y: 72.5, z: 8.5 });
  const { asyncRes: missRes } = await assertExactParity(
    'missing-unloaded-sections', missingBot, { name: 'iron_ore', radius: 32, limit: 2, cluster: true },
  );
  assert.equal(missRes.length, 1);
  assert.deepEqual(missRes[0].samplePos, { x: 14, y: 72, z: 8 }, 'unloaded neighbor at x=16 must NOT count as open_air');
  assert.equal(missRes[0].exposure, 'open_air');
  assert.ok(missRes.coverage.sectionsUnloaded > 0 && missRes.coverage.ratio < 1);

  // 6. Counter-example: Suspect / unconfirmed blocks (skips bridge cell splitting 1 cluster into 2, and masks air neighbor)
  const bridgeCol = makeSingleSectionCol(makeSparseSection((lx, ly, lz) => {
    if (ly === 8 && lz === 8 && (lx === 5 || lx === 6 || lx === 7)) return ironOreId;
    if (ly === 9 && lz === 8 && (lx === 5 || lx === 7)) return airId;
    return stoneId;
  }), stoneId);
  const suspectBot = makeBot((cx, cz) => (cx === 0 && cz === 0 ? bridgeCol : airCol), { x: 6.5, y: 72.5, z: 8.5 });
  const uncertainSet = new Set(['6,72,8', '5,73,8']);
  const { asyncRes: susRes } = await assertExactParity(
    'suspect-unconfirmed-blocks', suspectBot, { name: 'iron_ore', radius: 24, limit: 4, cluster: true },
    { isCellUncertain: (key) => uncertainSet.has(key) },
  );
  assert.equal(susRes.length, 2, 'uncertain bridge block must split cluster into 2');
  assert.equal(susRes.coverage.uncertainSkipped, 1);
  assert.equal(susRes.find((c) => c.samplePos.x === 5)?.exposure, 'buried');
  assert.equal(susRes.find((c) => c.samplePos.x === 7)?.exposure, 'open_air');

  // 7. Counter-example: Exposure picking inverts cluster ordering when early-exit cached groups are reused (limit=1)
  const invertCol = makeSingleSectionCol(makeSparseSection((lx, ly, lz) => {
    if (lx === 7 && ly === 8 && lz >= 8 && lz <= 13) return ironOreId;
    if (lx === 7 && ly === 9 && lz === 13) return airId;
    if (lx === 10 && ly === 8 && lz === 8) return ironOreId;
    if (lx === 10 && ly === 9 && lz === 8) return airId;
    return stoneId;
  }), airId);
  const invertBot = makeBot((cx, cz) => (cx === 0 && cz === 0 ? invertCol : airCol), { x: 8.5, y: 72.5, z: 8.5 });
  const { asyncRes: invRes } = await assertExactParity(
    'early-exit-exposure-order-inversion', invertBot, { name: 'iron_ore', radius: 40, limit: 1, cluster: true },
  );
  assert.equal(invRes.length, 1);
  assert.deepEqual(invRes[0].samplePos, { x: 10, y: 72, z: 8 }, 'exposure pick must invert order and select Cluster B over Cluster A');
  assert.equal(invRes[0].count, 1);
  assert.equal(invRes[0].exposure, 'open_air');

  // 8. Counter-example: Adversarial heap-replacement mixed dense + outer islands
  const bridgeSplitBot = makeBot((cx, cz) => (Math.abs(cx) <= 1 && Math.abs(cz) <= 1 ? stoneCol : cx % 2 === 0 && cz % 2 === 0 ? islandCol : airCol));
  await assertExactParity('adversarial-heap-replacement-mixed-islands', bridgeSplitBot, { name: 'stone', radius: 40, limit: 2, cluster: true });
});

test('Ticket #34: string-key fallback (>65000 coords) matches sync and async with exposure picking and equal-distance ties', async () => {
  const origin = { x: 0.5, y: 72.5, z: 0.5 };
  const matches = [
    { block: 'iron_ore', pos: { x: 70001, y: 72, z: 0 }, distance: 70001 },
    { block: 'iron_ore', pos: { x: 70000, y: 72, z: 1 }, distance: 70000.01 },
    { block: 'iron_ore', pos: { x: 70000, y: 72, z: -1 }, distance: 70000.01 },
    { block: 'iron_ore', pos: { x: 70000, y: 72, z: 0 }, distance: 70000 },
  ];
  // Mock bot cells: (70000,72,0) is buried; (70000,72,-1) and (70000,72,1) are both open_air dry at equal distance 70000.01!
  const cells = new Map([
    ['70000,72,0', 'iron_ore'],
    ['70001,72,0', 'iron_ore'],
    ['70000,72,1', 'iron_ore'],
    ['70000,72,-1', 'iron_ore'],
    ['69999,72,0', 'stone'],
    ['70000,73,0', 'stone'],
    ['70000,71,0', 'stone'],
  ]);
  const bot = { cells };
  const tables = getRegistryTables(mcData.blocksByStateId, mcData.blocksByName, mcData);
  const pickSync = makeClusterDryPicker(bot, null, tables, -64, 320, { mcData });
  const pickWalk = makeClusterDryPickerWalk(bot, null, tables, -64, 320, { mcData });

  const syncClusters = clusterMatches(matches, origin, 4, { truncated: false, pickExposure: pickSync });
  const asyncClusters = await clusterMatchesAsync(matches, origin, 4, {
    truncated: false,
    yieldBudgetMs: 0.5,
    pickExposureWalk: pickWalk,
  });

  assert.deepEqual(asyncClusters, syncClusters);
  assert.equal(asyncClusters.length, 1);
  assert.equal(asyncClusters[0].count, 4);
  assert.deepEqual(asyncClusters[0].samplePos, { x: 70000, y: 72, z: -1 }, 'equal-distance open_air tie must pick z=-1 over z=1');
  assert.equal(asyncClusters[0].exposure, 'open_air');
});
