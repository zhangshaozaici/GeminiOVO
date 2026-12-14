#!/usr/bin/env node
/**
 * Reproducible offline benchmark comparing external `setImmediate` event-loop
 * gaps against internal `WorldQuery.findBlocks` timing stats (`coverage`).
 *
 * Usage:
 *   npm run build && node scripts/bench-world-query.mjs
 *
 * Timing scope explanation:
 *   - Internal `computeMs` / `maxSyncSliceMs`: synchronous JS execution inside
 *     `WorldQuery.findBlocks` from before initial setup (`_syncScope`,
 *     `_resolveQuerySpec`, `_initWorldScan`, `_enumerateBoundedSections`)
 *     through section scanning, `_canEarlyExitClusters`, `_prepareMatches`,
 *     `clusterMatchesAsync`, `makeClusterDryPickerWalk`, `tagExposureMatchesAsync`,
 *     and final `QueryTurn.finish()` flush (excluding `await yieldTurn()` wait).
 *   - Internal `waitMs`: time spent suspended across `yieldCount` cooperative
 *     `setImmediate` yields (accounted separately from `computeMs`).
 *   - External `extMaxGapMs` / `extWallMs` / `extTurns`: measured from outside
 *     `ActionArbiter.execute -> MineflayerAdapter.execute('mc.find', ...)`,
 *     so it additionally includes capability validation, arbiter wrapper, and
 *     any sibling event-loop work.
 *
 * Do NOT gate CI on single-machine absolute millisecond thresholds; check
 * structural parity, yield alignment, and relative coverage instead.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const fromRoot = createRequire(resolve('package.json'));
const local = (file) => import(pathToFileURL(resolve('dist', `${file}.js`)).href);
const mcData = fromRoot('minecraft-data')('1.20.1');

const { WorldQuery } = await local('body/world-query/index');
const { MineflayerDriver } = await local('body/mineflayer-driver');
const { MineflayerAdapter } = await local('body/mineflayer-adapter');
const { ActionArbiter } = await local('daemon/action-arbiter');

const stoneState = mcData.blocksByName.stone.defaultState;
const airState = mcData.blocksByName.air.defaultState;

function makeSolidColumn(stateId, onlySectionIdx = null) {
  return {
    minY: -64,
    worldHeight: 384,
    sections: Array.from({ length: 24 }, (_, idx) => ({
      data: { value: onlySectionIdx === null || idx === onlySectionIdx ? stateId : airState },
    })),
  };
}

const solidStoneCol = makeSolidColumn(stoneState);
const islandStoneCol = makeSolidColumn(stoneState, 8);
const airCol = makeSolidColumn(airState);
const sparseCol = {
  minY: -64,
  worldHeight: 384,
  sections: Array.from({ length: 24 }, (_, idx) => (idx === 8
    ? { get: (p) => (p.x === 8 && p.y === 8 && p.z === 8 ? stoneState : airState) }
    : { data: { value: airState } })),
};

const SCENES = [
  {
    name: 'dense',
    getColumn: () => solidStoneCol,
    args: { kind: 'blocks', name: 'stone', radius: 12, limit: 16, cluster: true },
  },
  {
    name: 'islands',
    getColumn: (cx, cz) => (cx % 2 === 0 && cz % 2 === 0 ? islandStoneCol : airCol),
    args: { kind: 'blocks', name: 'stone', radius: 40, limit: 1, cluster: true },
  },
  {
    name: 'sparse',
    getColumn: (cx, cz) => (cx === 0 && cz === 0 ? sparseCol : airCol),
    args: { kind: 'blocks', name: 'stone', radius: 40, limit: 1, cluster: true },
  },
  {
    name: 'skipped-sections',
    getColumn: (cx, cz) => (cx === 0 && cz === 0 ? sparseCol : null),
    args: { kind: 'blocks', name: 'stone', radius: 48, limit: 4, cluster: true },
  },
];

const median = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const round2 = (n) => Number(n.toFixed(2));

const WARMUP = 2;
const RUNS = 5;

console.log('WorldQuery external event-loop vs internal timing comparison (warm medians):');
console.log('Scope: internal computeMs/maxSyncSliceMs covers setup -> scan -> early-exit -> prepare -> cluster -> exposure pick -> tag -> finish; waitMs tracks yield suspension separately.');

for (const scene of SCENES) {
  const adapter = new MineflayerAdapter();
  adapter.epoch = 1;
  const arbiter = new ActionArbiter(adapter);
  const lease = arbiter.acquire(`bench-${scene.name}`, 1);
  const bot = {
    entity: { position: { x: 8, y: 72, z: 8 } },
    game: { minY: -64, height: 384, dimension: 'overworld' },
    registry: mcData,
    world: { getColumn: scene.getColumn },
  };
  let checks = 0;
  const query = new WorldQuery({
    bot,
    mcData,
    isCellUncertain: () => {
      checks++;
      return false;
    },
    getEpoch: () => adapter.epoch,
    getDimension: () => bot.game.dimension,
  });
  adapter.driver = {
    epoch: 1,
    stopControls: () => true,
    session: { bot, tactical: {} },
    worldQuery: query,
    findBlocksAsync: MineflayerDriver.prototype.findBlocksAsync,
  };

  // Parity baseline via sync query
  const syncRes = query.findBlocksSync({
    name: scene.args.name,
    radius: scene.args.radius,
    limit: scene.args.limit,
    cluster: scene.args.cluster,
  });
  const syncJson = JSON.stringify(syncRes);

  const samples = [];
  for (let i = 0; i < WARMUP + RUNS; i++) {
    let done = false;
    const gaps = [];
    const start = performance.now();
    let prev = start;
    checks = 0;
    const record = () => {
      const now = performance.now();
      gaps.push(now - prev);
      prev = now;
    };
    function pulse() {
      if (done) return;
      record();
      setImmediate(pulse);
    }
    setImmediate(pulse);
    const res = await arbiter.execute(lease, false, (ctx) => adapter.execute('mc.find', scene.args, ctx));
    record();
    done = true;

    assert.equal(JSON.stringify(res), syncJson, `${scene.name}: async result diverged from sync`);
    assert.equal(Boolean(res.truncated), Boolean(syncRes.truncated), `${scene.name}: truncated flag diverged from sync`);
    if (i >= WARMUP) {
      samples.push({
        extTurns: gaps.length - 1,
        extMaxGapMs: Math.max(...gaps),
        extLastTurnMs: gaps.at(-1) ?? 0,
        extWallMs: prev - start,
        yieldCount: res.coverage.yieldCount,
        maxSyncSliceMs: res.coverage.maxSyncSliceMs,
        computeMs: res.coverage.computeMs,
        waitMs: res.coverage.waitMs,
        sectionsLoaded: res.coverage.sectionsLoaded,
        sectionsUnloaded: res.coverage.sectionsUnloaded,
        count: res[0]?.count ?? 0,
      });
    }
  }

  console.log(JSON.stringify({
    scene: scene.name,
    count: samples[0].count,
    sectionsLoaded: samples[0].sectionsLoaded,
    sectionsUnloaded: samples[0].sectionsUnloaded,
    extTurns: median(samples.map((s) => s.extTurns)),
    internalYieldCount: median(samples.map((s) => s.yieldCount)),
    extMaxGapMs: round2(median(samples.map((s) => s.extMaxGapMs))),
    internalMaxSyncSliceMs: round2(median(samples.map((s) => s.maxSyncSliceMs))),
    extLastTurnMs: round2(median(samples.map((s) => s.extLastTurnMs))),
    extWallMs: round2(median(samples.map((s) => s.extWallMs))),
    internalComputeMs: round2(median(samples.map((s) => s.computeMs))),
    internalWaitMs: round2(median(samples.map((s) => s.waitMs))),
  }));
}
