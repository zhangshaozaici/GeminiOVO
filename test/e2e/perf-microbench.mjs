#!/usr/bin/env node
/**
 * L3 offline performance micro-benchmark (`test/e2e/perf-microbench.mjs`).
 * Measures:
 *   1. Complex 3D cave/water A* search latency (P50/P95), expanded nodes, maxSliceMs.
 *   2. SectionIndex / WorldQuery 48m spherical ore scan latency (cold + warm P50/P95).
 *   3. Sandbox 20-job cold vs prewarmed startup latency & RSS.
 *
 * Compares against `docs/assets/records/2026-12-03-v62-microbench-baseline.json` (or `--baseline <file>`),
 * prints a clear PASS / REGRESSION summary, and optionally writes JSON (`--out`) or Markdown (`--markdown`).
 */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Vec3 } from 'vec3';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_BASELINE = resolve(ROOT, 'docs/assets/records/2026-12-03-v62-microbench-baseline.json');

const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    markdown: { type: 'string' },
    baseline: { type: 'string' },
    source: { type: 'string', default: 'dist' },
  },
  strict: false,
});

const BASE = resolve(ROOT, values.source === 'src' ? 'src' : 'dist');
const modUrl = (rel) => pathToFileURL(resolve(BASE, rel)).href;

const [
  { TerrainView },
  { TripPlanner },
  { Goals, navigationGoal },
  { NavigationMovements, routeSpec, startMove },
  { TripMemory },
  { BlockWritePolicy },
  { WorldQuery },
  { ChildProcessEngine, ScriptRunner },
] = await Promise.all([
  import(modUrl('body/navigation/terrain.js')),
  import(modUrl('body/navigation/planner.js')),
  import(modUrl('body/navigation/goals.js')),
  import(modUrl('body/navigation/movements.js')),
  import(modUrl('body/navigation/stuck-watchdog.js')),
  import(modUrl('policy/block-write-policy.js')),
  import(modUrl('body/world-query/index.js')),
  import(modUrl('runner/index.js')),
]);

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');
const ChunkColumn = require('prismarine-chunk')('1.20.1');
const World = require('prismarine-world')('1.20.1');

function stats(samples) {
  if (!samples.length) return { count: 0, mean: null, p50: null, p95: null, max: null };
  const s = samples.slice().sort((a, b) => a - b);
  const round = (v) => Math.round(v * 100) / 100;
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  const at = (q) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(s.length * q) - 1))];
  return { count: s.length, mean: round(mean), p50: round(at(0.5)), p95: round(at(0.95)), max: round(s[s.length - 1]) };
}

function summarizeNavCase(cWall, cMaxSlice, cExpanded, kinds) {
  const totalWallMs = cWall.reduce((a, b) => a + b, 0);
  const totalExpanded = cExpanded.reduce((a, b) => a + b, 0);
  const round2 = (v) => Math.round(v * 100) / 100;
  return {
    wallMs: stats(cWall),
    maxSliceMs: stats(cMaxSlice),
    expanded: stats(cExpanded),
    nodesPerSec: totalWallMs > 0 ? round2((totalExpanded / totalWallMs) * 1000) : 0,
    usPerNode: totalExpanded > 0 ? round2((totalWallMs * 1000) / totalExpanded) : null,
    kinds,
  };
}

async function benchNavigation() {
  const terrain = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 10) return 'bedrock';
      if (y >= 46) return 'stone';
      const waveZ = Math.round(Math.sin(x * 0.25) * 4);
      const floorY = 20 + Math.floor(x / 6);
      const dz = Math.abs(z - waveZ);
      if (x >= 8 && x <= 11 && z === waveZ + 3 && y === floorY) return 'lava';
      if (x >= 12 && x <= 16 && dz <= 2 && y === floorY) return 'water';
      if (x === 18 && dz <= 1 && y >= floorY + 1 && y <= floorY + 2) return 'stone';
      if (x >= -4 && x <= 32 && dz <= 3 && y >= floorY + 1 && y <= floorY + 4) {
        if (x > 0 && x % 5 === 0 && z === waveZ && y === floorY + 1) return 'stone';
        return 'air';
      }
      if (x >= 20 && x <= 30 && z >= 2 && z <= 7 && y >= floorY + 3 && y <= floorY + 5) return 'air';
      return 'stone';
    },
  });

  const policy = new BlockWritePolicy();
  const cases = [
    { name: 'cave-walk-22m-safe', start: { x: 0, y: 21, z: 0 }, to: { x: 22, y: 24, z: 0 }, route: 'safe', maxBreak: 0, maxPlace: 0 },
    { name: 'cave-edit-24m-wilderness', start: { x: 0, y: 21, z: 0 }, to: { x: 24, y: 25, z: -1 }, route: 'wilderness', maxBreak: 8, maxPlace: 4 },
    { name: 'cave-vertical-up-12', start: { x: 2, y: 21, z: 0 }, to: { x: 22, y: 31, z: 4 }, route: 'wilderness', maxBreak: 12, maxPlace: 8 },
    { name: 'cave-buried-unreachable', start: { x: 0, y: 21, z: 0 }, to: { x: 26, y: 38, z: 12 }, route: 'wilderness', maxBreak: 8, maxPlace: 4 },
  ];

  const wallSamples = [], cpuSamples = [], sliceMaxSamples = [], expandedSamples = [];
  const byCase = {};

  for (const c of cases) {
    const cWall = [], cExpanded = [], cMaxSlice = [], kinds = {};
    for (let i = 0; i < 5; i++) {
      const t = terrain.cached();
      const spec = routeSpec({ mode: c.route, maxBreak: c.maxBreak, maxPlace: c.maxPlace, searchTimeoutMs: 450 });
      const goal = navigationGoal(Goals.within(c.to, 1.5), t);
      const moves = new NavigationMovements({
        terrain: t, spec, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld', goal,
        scaffold: c.maxPlace > 0 ? 'cobblestone' : undefined, scaffoldCount: c.maxPlace > 0 ? 32 : 0,
        hasTool: () => true, miningCost: () => 450,
      });
      const start = startMove(c.start, spec.maxBreak, spec.maxPlace);
      const timing = { cpuMs: 0, maxSliceMs: 0, slices: 0, searches: 0, expanded: 0, prefixes: 0 };
      const planner = new TripPlanner({ spec, timing, now: () => performance.now(), guard: () => {} });
      const t0 = performance.now();
      const plan = await planner.plan(start, moves, goal, { prefix: true });
      const wallMs = performance.now() - t0;
      wallSamples.push(wallMs); cpuSamples.push(timing.cpuMs);
      sliceMaxSamples.push(timing.maxSliceMs); expandedSamples.push(timing.expanded);
      cWall.push(wallMs); cExpanded.push(timing.expanded); cMaxSlice.push(timing.maxSliceMs);
      kinds[plan.kind] = (kinds[plan.kind] ?? 0) + 1;
    }
    byCase[c.name] = summarizeNavCase(cWall, cMaxSlice, cExpanded, kinds);
  }

  // Extended navigation microbench cases (kept separate from core 4-case aggregation)
  const extended = {};

  // 1. work-12-ores-occluded
  {
    const oreTargets = [];
    const oreSet = new Set();
    for (let x = 15; x <= 16; x++) {
      for (let y = 21; y <= 23; y++) {
        for (let z = 0; z <= 1; z++) {
          oreTargets.push({ x, y, z });
          oreSet.add(`${x},${y},${z}`);
        }
      }
    }
    const workTerrain = new TerrainView({
      rawBlock: ({ x, y, z }) => {
        if (y <= 10) return 'bedrock';
        if (y <= 20 || y >= 26) return 'stone';
        if (oreSet.has(`${x},${y},${z}`)) return 'iron_ore';
        if (x >= -2 && x <= 12 && Math.abs(z) <= 3 && y >= 21 && y <= 24) return 'air';
        return 'stone';
      },
    });
    const cWall = [], cExpanded = [], cMaxSlice = [], kinds = {};
    for (let i = 0; i < 5; i++) {
      const t = workTerrain.cached();
      const spec = routeSpec({ mode: 'wilderness', maxBreak: 12, maxPlace: 4, searchTimeoutMs: 450 });
      const goal = navigationGoal(Goals.work({ op: 'dig', targets: oreTargets }), t);
      const moves = new NavigationMovements({
        terrain: t, spec, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld', goal,
        scaffold: 'cobblestone', scaffoldCount: 32,
        hasTool: () => true, miningCost: () => 450,
      });
      const start = startMove({ x: 0, y: 21, z: 0 }, spec.maxBreak, spec.maxPlace);
      const timing = { cpuMs: 0, maxSliceMs: 0, slices: 0, searches: 0, expanded: 0, prefixes: 0 };
      const planner = new TripPlanner({ spec, timing, now: () => performance.now(), guard: () => {} });
      const t0 = performance.now();
      const plan = await planner.plan(start, moves, goal, { prefix: true });
      const wallMs = performance.now() - t0;
      cWall.push(wallMs); cExpanded.push(timing.expanded); cMaxSlice.push(timing.maxSliceMs);
      kinds[plan.kind] = (kinds[plan.kind] ?? 0) + 1;
    }
    extended['work-12-ores-occluded'] = summarizeNavCase(cWall, cMaxSlice, cExpanded, kinds);
  }

  // 2. surface-40m-climb (real ChunkColumn + World so columnTopSolidY exercises empty upper sections)
  {
    const minY = -64, worldHeight = 384;
    const asyncWorld = new World(() => null, null, 0);
    const worldSync = asyncWorld.sync;
    const stoneId = mcData.blocksByName.stone.defaultState;
    const airId = mcData.blocksByName.air.defaultState;
    for (let cx = -1; cx <= 1; cx++) for (let cz = -1; cz <= 1; cz++) {
      const col = new ChunkColumn({ minY, worldHeight });
      for (let lx = 0; lx < 16; lx++) for (let lz = 0; lz < 16; lz++) {
        const wx = cx * 16 + lx, wz = cz * 16 + lz;
        for (let y = 16; y <= 59; y++) {
          const inRoom = wx >= -2 && wx <= 2 && wz >= -2 && wz <= 2 && y >= 20 && y <= 23;
          const rampY = 20 + Math.max(0, wx);
          const inShaft = wx >= 0 && wx <= 40 && Math.abs(wz) <= 1 && y >= rampY && y <= rampY + 3;
          col.setBlockStateId(new Vec3(lx, y, lz), (inRoom || inShaft) ? airId : stoneId);
        }
      }
      worldSync.setColumn(cx, cz, col, false);
    }
    const surfaceTerrain = new TerrainView({ world: worldSync, game: { dimension: 'overworld', minY, height: worldHeight } });
    const cWall = [], cExpanded = [], cMaxSlice = [], kinds = {};
    for (let i = 0; i < 5; i++) {
      const t = surfaceTerrain.cached();
      const spec = routeSpec({ mode: 'wilderness', maxBreak: 16, maxPlace: 16, searchTimeoutMs: 450 });
      const goal = navigationGoal(Goals.surface({ minY: 60 }), t);
      const moves = new NavigationMovements({
        terrain: t, spec, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld', goal,
        scaffold: 'cobblestone', scaffoldCount: 32,
        hasTool: () => true, miningCost: () => 450,
      });
      const start = startMove({ x: 0, y: 20, z: 0 }, spec.maxBreak, spec.maxPlace);
      const timing = { cpuMs: 0, maxSliceMs: 0, slices: 0, searches: 0, expanded: 0, prefixes: 0 };
      const planner = new TripPlanner({ spec, timing, now: () => performance.now(), guard: () => {} });
      const t0 = performance.now();
      const plan = await planner.plan(start, moves, goal, { prefix: true });
      const wallMs = performance.now() - t0;
      cWall.push(wallMs); cExpanded.push(timing.expanded); cMaxSlice.push(timing.maxSliceMs);
      kinds[plan.kind] = (kinds[plan.kind] ?? 0) + 1;
    }
    extended['surface-40m-climb'] = summarizeNavCase(cWall, cMaxSlice, cExpanded, kinds);
  }

  // 3. replan-10-rounds-warm (reuses single TripMemory across 10 consecutive replan rounds)
  {
    const memory = new TripMemory();
    memory.scope(1, 'overworld');
    const toolBudget = {
      heldSlot: 36,
      items: new Map([
        [36, { slot: 36, name: 'iron_pickaxe', type: mcData.itemsByName.iron_pickaxe.id, remaining: 250, enchants: [] }],
        [37, { slot: 37, name: 'iron_shovel', type: mcData.itemsByName.iron_shovel.id, remaining: 250, enchants: [] }],
        [38, { slot: 38, name: 'iron_axe', type: mcData.itemsByName.iron_axe.id, remaining: 250, enchants: [] }],
      ]),
    };
    const cWall = [], cExpanded = [], cMaxSlice = [], kinds = {};
    for (let i = 0; i < 10; i++) {
      const t = terrain.cached();
      const spec = routeSpec({ mode: 'wilderness', maxBreak: 8, maxPlace: 4, searchTimeoutMs: 450 });
      const goal = navigationGoal(Goals.within({ x: 24, y: 25, z: -1 }, 1.5), t);
      const moves = new NavigationMovements({
        terrain: t, spec, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld', goal,
        memory, toolBudget,
        scaffold: 'cobblestone', scaffoldCount: 32,
      });
      const sx = i % 3;
      const start = startMove({ x: sx, y: 21, z: 0 }, spec.maxBreak, spec.maxPlace);
      const timing = { cpuMs: 0, maxSliceMs: 0, slices: 0, searches: 0, expanded: 0, prefixes: 0 };
      const planner = new TripPlanner({ spec, timing, now: () => performance.now(), guard: () => {}, regions: memory.regions });
      const t0 = performance.now();
      const plan = await planner.plan(start, moves, goal, { prefix: true });
      const wallMs = performance.now() - t0;
      cWall.push(wallMs); cExpanded.push(timing.expanded); cMaxSlice.push(timing.maxSliceMs);
      kinds[plan.kind] = (kinds[plan.kind] ?? 0) + 1;
    }
    extended['replan-10-rounds-warm'] = summarizeNavCase(cWall, cMaxSlice, cExpanded, kinds);
  }

  // 4. unreachable-safe-mode (sealed room target with safe route, 0 edits)
  {
    const sealedTerrain = new TerrainView({
      rawBlock: ({ x, y, z }) => {
        if (y <= 10) return 'bedrock';
        if (y <= 20 || y >= 26) return 'stone';
        if (x >= -4 && x <= 14 && Math.abs(z) <= 4 && y >= 21 && y <= 24) return 'air';
        if (x >= 24 && x <= 28 && z >= 10 && z <= 14 && y >= 21 && y <= 24) return 'air';
        return 'stone';
      },
    });
    const cWall = [], cExpanded = [], cMaxSlice = [], kinds = {};
    for (let i = 0; i < 5; i++) {
      const t = sealedTerrain.cached();
      const spec = routeSpec({ mode: 'safe', maxBreak: 0, maxPlace: 0, searchTimeoutMs: 450 });
      const goal = navigationGoal(Goals.within({ x: 26, y: 21, z: 12 }, 1.5), t);
      const moves = new NavigationMovements({
        terrain: t, spec, blockPolicy: policy, worldProfile: 'local', dimension: 'overworld', goal,
        hasTool: () => true, miningCost: () => 450,
      });
      const start = startMove({ x: 0, y: 21, z: 0 }, spec.maxBreak, spec.maxPlace);
      const timing = { cpuMs: 0, maxSliceMs: 0, slices: 0, searches: 0, expanded: 0, prefixes: 0 };
      const planner = new TripPlanner({ spec, timing, now: () => performance.now(), guard: () => {} });
      const t0 = performance.now();
      const plan = await planner.plan(start, moves, goal, { prefix: true });
      const wallMs = performance.now() - t0;
      cWall.push(wallMs); cExpanded.push(timing.expanded); cMaxSlice.push(timing.maxSliceMs);
      kinds[plan.kind] = (kinds[plan.kind] ?? 0) + 1;
    }
    extended['unreachable-safe-mode'] = summarizeNavCase(cWall, cMaxSlice, cExpanded, kinds);
  }

  return {
    totalRuns: wallSamples.length,
    wallMs: stats(wallSamples),
    cpuMs: stats(cpuSamples),
    maxSliceMs: stats(sliceMaxSamples),
    expanded: stats(expandedSamples),
    byCase,
    extended,
  };
}

async function benchSectionScan() {
  const minY = -64, worldHeight = 384;
  const asyncWorld = new World(() => null, null, 0);
  const worldSync = asyncWorld.sync;
  const stoneId = mcData.blocksByName.stone.defaultState;
  const ironId = mcData.blocksByName.iron_ore.defaultState;
  const coalId = mcData.blocksByName.coal_ore.defaultState;
  const airId = mcData.blocksByName.air.defaultState;

  for (let cx = -3; cx <= 3; cx++) for (let cz = -3; cz <= 3; cz++) {
    const col = new ChunkColumn({ minY, worldHeight });
    for (let lx = 0; lx < 16; lx++) for (let lz = 0; lz < 16; lz++) for (let y = 16; y < 48; y++) {
      const wx = cx * 16 + lx, wz = cz * 16 + lz;
      const h = ((wx * 73856093) ^ (y * 19349663) ^ (wz * 83492791)) >>> 0;
      if (y >= 28 && y <= 33 && ((wx + wz) % 7 === 0 || (wx - wz) % 9 === 0)) col.setBlockStateId(new Vec3(lx, y, lz), airId);
      else if (h % 97 === 0) col.setBlockStateId(new Vec3(lx, y, lz), ironId);
      else if (h % 71 === 0) col.setBlockStateId(new Vec3(lx, y, lz), coalId);
      else col.setBlockStateId(new Vec3(lx, y, lz), stoneId);
    }
    worldSync.setColumn(cx, cz, col, false);
  }

  const bot = {
    registry: mcData, game: { dimension: 'overworld', minY, height: worldHeight },
    entity: { position: new Vec3(8.5, 32, 8.5) }, world: worldSync,
    blockAt(pos) { const b = worldSync.getBlock(pos); if (!b) return null; if (!b.position) b.position = pos.floored(); return b; },
  };
  const wq = new WorldQuery({ bot, mcData });
  const origin = new Vec3(8.5, 32, 8.5);
  const tCold0 = performance.now();
  const coldHits = await wq.findBlocks({ origin, blocks: ['iron_ore', 'coal_ore'], radius: 48, limit: 64, exposedOnly: false });
  const coldMs = Math.round((performance.now() - tCold0) * 100) / 100;

  const warmAll = [], warmExposed = [];
  let exposedCount = 0;
  for (let i = 0; i < 30; i++) {
    const t0 = performance.now();
    await wq.findBlocks({ origin, blocks: ['iron_ore', 'coal_ore'], radius: 48, limit: 64, exposedOnly: false });
    warmAll.push(performance.now() - t0);
    const t1 = performance.now();
    const exp = await wq.findBlocks({ origin, blocks: ['iron_ore', 'coal_ore'], radius: 48, limit: 64, exposedOnly: true });
    warmExposed.push(performance.now() - t1);
    exposedCount = exp.length;
  }
  return { chunksLoaded: 49, sectionsIndexed: wq.sectionIndex.cache.size, radius: 48, coldMs, coldHits: coldHits.length, exposedHits: exposedCount, warmAllMs: stats(warmAll), warmExposedMs: stats(warmExposed) };
}

async function benchSandbox() {
  async function runMode(prewarm, count) {
    const engine = new ChildProcessEngine({ prewarm, ...(prewarm ? {} : { maxJobsPerWorker: 1 }) });
    const runner = new ScriptRunner({ engine, wallMs: 5000 });
    const dispatch = async () => ({ status: 'ok', effects: 'confirmed' });
    const jobWall = [], forkToReady = [], prewarmOutcomes = {};
    let reusedCount = 0;
    try {
      if (prewarm && engine.spare) await engine.spare.readyPromise;
      for (let i = 0; i < count; i++) {
        if (prewarm && engine.spare) await engine.spare.readyPromise;
        const t0 = performance.now();
        const res = await runner.run({ code: 'return { i: 1 + 1 };', wallMs: 5000, maxReadCalls: 10, maxWriteCalls: 0 }, dispatch);
        const wall = performance.now() - t0;
        if (res?.state !== 'ok') throw new Error(`Sandbox benchmark job ${i} failed (prewarm=${prewarm}): state=${res?.state} stderr=${res?.stderr ?? ''}`);
        jobWall.push(wall);
        const ftr = res?.phases?.fork_to_ready_ms;
        if (Number.isFinite(ftr)) forkToReady.push(ftr);
        if (res?.phases?.worker_reused) reusedCount++;
        const outcome = res?.phases?.prewarm_outcome ?? 'unknown';
        prewarmOutcomes[outcome] = (prewarmOutcomes[outcome] ?? 0) + 1;
        await runner.waitForHandoff?.();
      }
      const rssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 100) / 100;
      return { runs: count, prewarm, reusedCount, prewarmOutcomes, jobWallMs: stats(jobWall), forkToReadyMs: stats(forkToReady), hostRssMb: rssMb };
    } finally {
      const keepAlive = setInterval(() => {}, 100);
      try { await runner.close(); } finally { clearInterval(keepAlive); }
    }
  }
  return { cold: await runMode(false, 20), warm: await runMode(true, 20) };
}

function compareBaseline(report, baseline) {
  if (!baseline) return { status: 'NO_BASELINE', checks: [] };
  const scale = process.env.CI === 'true' ? 1.5 : 1;
  const specs = [
    { name: 'nav.wall.p95_ms', cur: report.navigation.wallMs.p95, base: baseline.navigation?.wallMs?.p95, limit: Math.max(250, (baseline.navigation?.wallMs?.p95 ?? 100) * 3.5 * scale) },
    { name: 'nav.maxSlice.p95_ms', cur: report.navigation.maxSliceMs.p95, base: baseline.navigation?.maxSliceMs?.p95, limit: Math.max(20, (baseline.navigation?.maxSliceMs?.p95 ?? 5) * 4.0 * scale) },
    { name: 'scan.cold_ms', cur: report.sectionScan.coldMs, base: baseline.sectionScan?.coldMs, limit: Math.max(350, (baseline.sectionScan?.coldMs ?? 100) * 3.5 * scale) },
    { name: 'scan.warmExposed.p95_ms', cur: report.sectionScan.warmExposedMs.p95, base: baseline.sectionScan?.warmExposedMs?.p95, limit: Math.max(5, (baseline.sectionScan?.warmExposedMs?.p95 ?? 1) * 5.0 * scale) },
    { name: 'sandbox.warm.p95_ms', cur: report.sandbox.warm.jobWallMs.p95, base: baseline.sandbox?.warm?.jobWallMs?.p95, limit: Math.max(40, (baseline.sandbox?.warm?.jobWallMs?.p95 ?? 10) * 4.5 * scale) },
    { name: 'sandbox.warm.reused', cur: report.sandbox.warm.reusedCount, base: baseline.sandbox?.warm?.reusedCount, min: 15 },
  ];
  const checks = specs.map((s) => {
    const ok = s.min !== undefined ? s.cur >= s.min : s.cur <= s.limit;
    const budget = s.min !== undefined ? `>=${s.min}` : `<=${Math.round(s.limit * 100) / 100}`;
    return { name: s.name, current: s.cur, baseline: s.base ?? null, budget, status: ok ? 'PASS' : 'REGRESSION' };
  });
  return { status: checks.every((c) => c.status === 'PASS') ? 'PASS' : 'REGRESSION', checks };
}

function renderMarkdown(report, summary) {
  const rows = summary.checks.map((c) => `| \`${c.name}\` | ${c.current} | ${c.baseline ?? '—'} | ${c.budget} | ${c.status} |`);
  return [
    `### Performance Microbench (${summary.status})`,
    '',
    `- Node: \`${report.nodeVersion}\` | Platform: \`${report.platform}\` | Source: \`${report.sourceBase}\``,
    '',
    '| Metric | Current | Baseline | Budget | Status |',
    '| :--- | ---: | ---: | ---: | :---: |',
    ...rows,
    '',
  ].join('\n');
}

const report = {
  recordedAt: new Date().toISOString(),
  nodeVersion: process.version,
  platform: `${process.platform}-${process.arch}`,
  sourceBase: BASE.endsWith('dist') ? 'dist' : 'src',
  navigation: await benchNavigation(),
  sectionScan: await benchSectionScan(),
  sandbox: await benchSandbox(),
};

const baselinePath = values.baseline ? resolve(ROOT, values.baseline) : DEFAULT_BASELINE;
const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : null;
const comparison = compareBaseline(report, baseline);
report.comparison = comparison;

if (values.out) {
  const outPath = resolve(ROOT, values.out);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
}
if (values.markdown) {
  const mdPath = resolve(ROOT, values.markdown);
  await mkdir(dirname(mdPath), { recursive: true });
  await writeFile(mdPath, renderMarkdown(report, comparison), 'utf8');
}

console.log(`[perf-microbench] ${comparison.status} (${report.platform}, ${report.nodeVersion})`);
for (const c of comparison.checks) {
  console.log(`  [${c.status}] ${c.name}: current=${c.current} baseline=${c.baseline ?? 'n/a'} budget=${c.budget}`);
}
console.log('  [nav-cases] case                      | wall.p95_ms | expanded.mean | nodes/sec | us/node | kinds');
for (const [name, s] of [...Object.entries(report.navigation.byCase), ...Object.entries(report.navigation.extended)]) {
  const kindsStr = Object.entries(s.kinds).map(([k, v]) => `${k}:${v}`).join(',');
  console.log(
    `  [nav-cases] ${name.padEnd(25)} | ${String(s.wallMs.p95).padStart(11)} | ${String(s.expanded.mean).padStart(13)} | ${String(s.nodesPerSec).padStart(9)} | ${String(s.usPerNode ?? 'n/a').padStart(7)} | ${kindsStr}`
  );
}
if (comparison.status === 'REGRESSION') {
  process.exitCode = 1;
}
