import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BULK_JUNK_ITEMS,
  CROP_CATALOG,
  CROP_HARVEST_RESULTS,
  CROP_HARVEST_SOURCES,
  LIVING_CROP_MATURE_AGE,
  PREFERRED_FUELS,
  SEED_TO_CROP,
  isFuelItem,
} from '../../dist/contracts/index.js';
import * as BodyIndex from '../../dist/body/index.js';
import * as BodyPortMod from '../../dist/body/body-port.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { compilePlacementSpec } from '../../dist/body/world/placement-spec.js';
import { TerrainView } from '../../dist/body/navigation/terrain.js';
import { AutonomyStack, AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { BoundedMatchHeap, clusterMatches } from '../../dist/body/world-query/cluster-search.js';
import { computeSwimControls, followWater } from '../../dist/body/navigation/water-locomotion.js';
import { PLAYBOOK_MODULES } from '../../dist/runner/playbooks/index.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const readSrc = (rel) => readFileSync(resolve(ROOT, rel), 'utf8');

test('Part 6: single-source junk, fuel, and crop catalogs are frozen and shared across layers', () => {
  assert.throws(() => BULK_JUNK_ITEMS.add('diamond'), TypeError);
  assert.ok(BULK_JUNK_ITEMS.has('cobblestone') && BULK_JUNK_ITEMS.has('rotten_flesh'));
  assert.equal(Object.isFrozen(PREFERRED_FUELS), true);
  assert.equal(isFuelItem('coal'), true);
  assert.equal(isFuelItem('oak_planks'), true);
  assert.equal(isFuelItem('cobblestone'), false);
  assert.equal(Object.isFrozen(CROP_CATALOG), true);
  assert.equal(Object.isFrozen(SEED_TO_CROP), true);
  assert.equal(LIVING_CROP_MATURE_AGE.wheat, 7);
  assert.equal(LIVING_CROP_MATURE_AGE.beetroots, 3);
  assert.equal(CROP_HARVEST_SOURCES.carrot, 'carrots');
  assert.deepEqual(CROP_HARVEST_RESULTS.beetroots, ['beetroot', 'beetroot_seeds']);

  // Playbooks and body modules consume the injected/imported single source rather than redefining local copies.
  assert.equal(PLAYBOOK_MODULES.transfer != null, true);
  assert.equal(globalThis.__SURVIVAL_CATALOGS.BULK_JUNK_ITEMS, BULK_JUNK_ITEMS);
  assert.equal(globalThis.__SURVIVAL_CATALOGS.PREFERRED_FUELS, PREFERRED_FUELS);
  assert.equal(globalThis.__SURVIVAL_CATALOGS.CROP_CATALOG, CROP_CATALOG);

  const terrain = new TerrainView({
    blockAt: (p) => (p.y === 63 ? { name: 'farmland', boundingBox: 'block', shapes: [[0, 0, 0, 1, 0.9375, 1]] } : { name: 'air', boundingBox: 'empty', shapes: [] }),
  });
  const wheatSpec = compilePlacementSpec(terrain, { pos: { x: 0, y: 64, z: 0 }, block: 'wheat' });
  assert.equal(wheatSpec.kind, 'crop');
  assert.equal(wheatSpec.expectedItem, 'wheat_seeds');
});

test('Part 6: prototype mixin this:any blind spots eliminated in movements, daemon, and driver mixins', () => {
  const movementsSrc = readSrc('src/body/navigation/movements.ts');
  assert.equal(/Object\.assign\(\s*NavigationMovements\.prototype/.test(movementsSrc), false);
  for (const rel of [
    'src/body/navigation/ground-moves.ts',
    'src/body/navigation/edit-moves.ts',
    'src/body/navigation/vertical-moves.ts',
    'src/daemon/memory-tool-handler.ts',
    'src/daemon/reflex-orchestrator.ts',
    'src/daemon/plan-runner.ts',
    'src/daemon/job-queue-manager.ts',
    'src/body/protocol/bot-event-bridge.ts',
    'src/body/reflex/driver-reflex-observer.ts',
    'src/body/reflex/vital-exit-runner.ts',
    'src/body/inventory/window-transport.ts',
    'src/body/v5/move-executor.ts',
    'src/body/v5/equip-executor.ts',
    'src/body/v5/dig-and-place-driver.ts',
  ]) {
    const src = readSrc(rel);
    assert.equal(/\bthis:\s*any\b/.test(src), false, `${rel} must not contain "this: any"`);
  }
  const driverSrc = readSrc('src/body/mineflayer-driver.ts');
  assert.equal(/\[mixinMethod:\s*string\]:\s*any/.test(driverSrc), false);
});

test('Part 6: extracted helpers and production barrel boundaries work cleanly', () => {
  assert.equal('FakeBodyAdapter' in BodyIndex, false);
  assert.equal('FakeBodyAdapter' in BodyPortMod, false);
  assert.equal(Object.getPrototypeOf(FakeBodyAdapter.prototype), BodyPortMod.BodyPort.prototype);

  assert.equal(typeof computeSwimControls, 'function');
  assert.equal(typeof followWater, 'function');

  const heap = new BoundedMatchHeap(2);
  heap.push({ distSq: 9, x: 3, y: 0, z: 0, pos: { x: 3, y: 0, z: 0 }, distance: 3, block: 'iron_ore' });
  heap.push({ distSq: 1, x: 1, y: 0, z: 0, pos: { x: 1, y: 0, z: 0 }, distance: 1, block: 'iron_ore' });
  heap.push({ distSq: 4, x: 2, y: 0, z: 0, pos: { x: 2, y: 0, z: 0 }, distance: 2, block: 'iron_ore' });
  const sorted = heap.toSortedResults();
  assert.equal(sorted.length, 2);
  assert.equal(sorted[0].distance, 1);
  assert.equal(sorted[1].distance, 2);
  const clusters = clusterMatches(sorted, { x: 0, y: 0, z: 0 }, 5);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].count, 2);

  const stack = new AutonomyStack({ epoch: 1 });
  stack.registerRule({
    id: 'test_vital',
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    evaluate: () => ({ id: 'mc.move', hazard: 'lava', safeOnly: true, args: { to: { x: 1, y: 64, z: 0 } } }),
  });
  const res = stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1000, obs: { pos: { x: 0, y: 64, z: 0 } } });
  assert.equal(res.accepted, true);
  assert.equal(res.proposal.tier, AUTONOMY_TIERS.VITAL_ESCAPE);
});
