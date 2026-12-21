// Optional release check. Both installations must already be provisioned.
// Proves the EXACT SAME candidate JAR (matching SHA-256) boots, loads, executes a real Kotlin plan decision,
// shuts down cleanly, and restarts cleanly in BOTH:
//   1. Clean isolated Forge 1.20.1-47.4.10 (WITHOUT Kotlin for Forge)
//   2. Isolated ATM9 Skyblock copy (WITH kotlinforforge-4.12.0-all.jar), never modifying original saves!
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { McpClient, waitForJobSettled } from '../lib/mcp-client.mjs';
import { HarnessClient, countItem, posKey } from '../lib/harness-client.mjs';
import {
  assertDirectoryUnchanged,
  listModJars,
  safeRemoveDir,
  scanLogsForFatalErrors,
  sha256File,
  snapshotDirectory,
  startIsolatedForgeServer,
  stopIsolatedForgeServer,
} from '../lib/env-runner.mjs';

const OWNER_UUID = '44444444-4444-4444-8444-444444444444';
const OWNER_NAME = 'DualEnvOwner';

let jarPath = null;
let jarSha256 = null;
let cleanForgeDir = null;
let atm9CopyDir = null;
let cleanBeforeSnap = null;
let atm9BeforeSnap = null;

async function runSingleEnvSmokeAndRestart({ sourceDir, label, isModpack, extraBoot1Check = null }) {
  let srv1 = null;
  let srv2 = null;
  try {
    // 1. First boot
    srv1 = await startIsolatedForgeServer({
      sourceDir,
      jarPath,
      worldName: `dual-${label}-world`,
      harnessEnabled: true,
      isModpack,
      label: `dual-${label}-boot1`,
    });
    assert.equal(srv1.jarSha256, jarSha256, `${label} must run exact same candidate JAR SHA-256`);

    const fatal1 = scanLogsForFatalErrors(srv1.getLogs());
    assert.deepEqual(
      fatal1,
      [],
      `${label} first boot logs contain fatal classloading/Kotlin errors:\n${JSON.stringify(fatal1, null, 2)}`
    );

    // 2. Live MCP + real Kotlin plan decision (take 1 iron ingot from allowed chest)
    const harness = new HarnessClient(srv1.endpoint);
    const client = new McpClient(srv1.endpoint);
    const initRes = await client.initialize(`dual-${label}-1`);
    assert.equal(initRes.status, 200, `${label} MCP initialize failed: ${initRes.text}`);

    await harness.resetArena({ x: 0, y: 64, z: 0 }, 16);
    await harness.bindOwner({ owner_uuid: OWNER_UUID, owner_name: OWNER_NAME, pos: { x: -2, y: 64, z: 0 } });
    const join1 = await client.callTool('companion_join', {});
    assert.ok(join1.companion_uuid);

    const chest = { x: 2, y: 64, z: 0 };
    await harness.setBlocks([
      { pos: chest, block_id: 'minecraft:chest', items: [{ slot: 0, item_id: 'minecraft:iron_ingot', count: 4 }] },
    ]);
    await harness.setCompanionInventory({ items: [] });

    const sub = await client.callTool('plan_submit', {
      request_id: `dual-${label}-take1`,
      budget: { max_steps: 8, max_ticks: 500, break_budget: 0, place_budget: 0 },
      steps: [
        { id: 'm', type: 'move_to', target: chest, range: 2.5 },
        { id: 'o', type: 'open_container', pos: chest },
        { id: 't', type: 'transfer_item', direction: 'take', pos: chest, item_id: 'minecraft:iron_ingot', count: 1 },
        { id: 'c', type: 'close_container' },
      ],
    });
    const settled = await waitForJobSettled(client, { job_id: sub.job_id }, { timeoutMs: 30000 });
    assert.equal(settled.status, 'completed', `${label} take-1 plan did not complete: ${JSON.stringify(settled)}`);
    assert.equal(settled.receipt.effects, 'confirmed');
    assert.equal(settled.receipt.taken_count, 1);
    assert.equal(settled.decision_trace?.engine_language, 'kotlin', `${label} must execute real Kotlin planning logic`);
    assert.ok(Number(settled.decision_trace?.kotlin_decision_count) >= 1);

    const truth1 = await harness.inspectTruth({ container_positions: [chest], check_companion: true });
    assert.equal(countItem(truth1.containers[posKey(chest)].items, 'minecraft:iron_ingot'), 3);
    assert.equal(countItem(truth1.companion.inventory, 'minecraft:iron_ingot'), 1);

    if (extraBoot1Check) {
      await extraBoot1Check(client, harness);
    }

    await client.closeSession();
    // ATM9 modpack idle worker pools (flagged by AllTheLeaks) can take ~60s to expire after MinecraftServer finishes stopping.
    const stop1 = await stopIsolatedForgeServer(srv1, { cleanup: false, timeoutMs: isModpack ? 90000 : 45000 });
    assert.equal(stop1.exitCode, 0, `${label} first shutdown exited with code ${stop1.exitCode}`);
    const fatalStop1 = scanLogsForFatalErrors(stop1.logs);
    assert.deepEqual(fatalStop1, [], `${label} shutdown logs contain fatal errors:\n${JSON.stringify(fatalStop1, null, 2)}`);

    // 3. Clean restart on exact same isolated world & home
    srv2 = await startIsolatedForgeServer({
      sourceDir,
      jarPath,
      worldName: `dual-${label}-world`,
      homeDir: srv1.homeDir,
      reuseWorkDir: srv1.workDir,
      harnessEnabled: true,
      isModpack,
      label: `dual-${label}-boot2`,
    });
    const fatal2 = scanLogsForFatalErrors(srv2.getLogs());
    assert.deepEqual(fatal2, [], `${label} restart logs contain fatal errors:\n${JSON.stringify(fatal2, null, 2)}`);

    const client2 = new McpClient(srv2.endpoint);
    const init2 = await client2.initialize(`dual-${label}-2`);
    assert.equal(init2.status, 200);
    const join2 = await client2.callTool('companion_join', {});
    assert.equal(join2.companion_uuid, join1.companion_uuid, `${label} restart must preserve companion UUID`);

    const harness2 = new HarnessClient(srv2.endpoint);
    const truth2 = await harness2.inspectTruth({ check_companion: true });
    assert.equal(
      countItem(truth2.companion.inventory, 'minecraft:iron_ingot'),
      1,
      `${label} restart must preserve companion inventory`
    );

    await client2.closeSession();
    const stop2 = await stopIsolatedForgeServer(srv2, { cleanup: true, timeoutMs: isModpack ? 90000 : 45000 });
    assert.equal(stop2.exitCode, 0, `${label} second shutdown exited with code ${stop2.exitCode}`);
  } finally {
    if (srv2) await stopIsolatedForgeServer(srv2, { cleanup: false }).catch(() => {});
    if (srv1) {
      await stopIsolatedForgeServer(srv1, { cleanup: false }).catch(() => {});
      safeRemoveDir(srv1.workDir);
    }
  }
}

test('DUAL-01 candidate JAR SHA-256 pinned and dual-env preconditions verified (clean Forge without KFF + ATM9 copy with KFF 4.12.0)', () => {
  const rawJar = process.env.GEMINI_OVO_ACCEPTANCE_JAR || process.env.GEMINI_OVO_JAR;
  const rawClean = process.env.GEMINI_OVO_ACCEPTANCE_CLEAN_FORGE_DIR;
  const rawAtm9 = process.env.GEMINI_OVO_ACCEPTANCE_ATM9_COPY_DIR;

  assert.ok(rawJar, 'dual-env requires --jar <candidate.jar>');
  assert.ok(rawClean, 'dual-env requires --clean-forge-dir <clean-forge-1.20.1-dir>');
  assert.ok(rawAtm9, 'dual-env requires --atm9-copy-dir <isolated-atm9-copy-dir>');

  jarPath = resolve(rawJar);
  cleanForgeDir = resolve(rawClean);
  atm9CopyDir = resolve(rawAtm9);

  assert.ok(existsSync(jarPath), `Candidate JAR not found: ${jarPath}`);
  assert.ok(existsSync(cleanForgeDir), `Clean Forge dir not found: ${cleanForgeDir}`);
  assert.ok(existsSync(atm9CopyDir), `ATM9 copy dir not found: ${atm9CopyDir}`);
  assert.notEqual(cleanForgeDir, atm9CopyDir, 'clean-forge-dir and atm9-copy-dir must be distinct directories');

  jarSha256 = sha256File(jarPath);
  assert.match(jarSha256, /^[0-9a-f]{64}$/);

  const cleanMods = listModJars(cleanForgeDir);
  const kffInClean = cleanMods.filter((m) => /kotlinforforge|kff/i.test(m));
  assert.deepEqual(
    kffInClean,
    [],
    `Clean Forge environment MUST NOT have Kotlin for Forge installed; found: ${kffInClean.join(', ')}`
  );

  const atm9Mods = listModJars(atm9CopyDir);
  const kffInAtm9 = atm9Mods.filter((m) => /kotlinforforge/i.test(m));
  assert.ok(
    kffInAtm9.length > 0,
    `ATM9 Skyblock copy MUST contain kotlinforforge (expected kotlinforforge-4.12.0-all.jar) in mods/; found 0 matches`
  );

  // Capture non-mutation baseline snapshots of BOTH original directories before booting anything
  cleanBeforeSnap = snapshotDirectory(cleanForgeDir);
  atm9BeforeSnap = snapshotDirectory(atm9CopyDir);
});

test('DUAL-02 exact candidate JAR runs cleanly in isolated Clean Forge 1.20.1-47.4.10 (NO KFF) with live Kotlin decision and clean restart', async () => {
  assert.ok(jarPath && cleanForgeDir, 'DUAL-01 preconditions failed');
  await runSingleEnvSmokeAndRestart({
    sourceDir: cleanForgeDir,
    label: 'clean-forge',
    isModpack: false,
  });
});

test('DUAL-03 exact same candidate JAR runs cleanly in isolated ATM9 Skyblock copy (WITH KFF 4.12.0) with live Kotlin decision and clean restart', async () => {
  assert.ok(jarPath && atm9CopyDir, 'DUAL-01 preconditions failed');
  await runSingleEnvSmokeAndRestart({
    sourceDir: atm9CopyDir,
    label: 'atm9-skyblock',
    isModpack: true,
    extraBoot1Check: async (client, harness) => {
      const drawer = { x: 4, y: 64, z: 0 };
      const sophChest = { x: 6, y: 64, z: 0 };
      const inscriber = { x: 8, y: 64, z: 0 };
      await harness.setBlocks([
        { pos: drawer, block_id: 'functionalstorage:oak_1' },
        { pos: sophChest, block_id: 'sophisticatedstorage:chest' },
        { pos: inscriber, block_id: 'ae2:inscriber' },
      ]);

      // Read-only IItemHandler observation on ATM9 blocks + unloaded chunk guard
      const obsDrawer = (await client.callTool('observe', { scope: 'container', block_pos: drawer })).container;
      assert.equal(obsDrawer.access, 'allowed');
      assert.equal(obsDrawer.capability_source, 'item_handler');
      assert.equal(obsDrawer.slot_limit, 2048);

      const obsSoph = (await client.callTool('observe', { scope: 'container', block_pos: sophChest })).container;
      assert.equal(obsSoph.access, 'allowed');
      assert.equal(obsSoph.capability_source, 'item_handler');

      const obsInsc = (await client.callTool('observe', { scope: 'container', block_pos: inscriber })).container;
      assert.equal(obsInsc.access, 'allowed');
      assert.equal(obsInsc.capability_source, 'item_handler');

      const farBefore = (await harness.inspectTruth({ chunk_coords: [{ cx: 500, cz: 500 }] })).chunks['500,500'].loaded;
      assert.equal(farBefore, false);
      const farObs = (await client.callTool('observe', { scope: 'container', block_pos: { x: 8000, y: 64, z: 8000 } })).container;
      assert.equal(farObs.state, 'unloaded');
      const farAfter = (await harness.inspectTruth({ chunk_coords: [{ cx: 500, cz: 500 }] })).chunks['500,500'].loaded;
      assert.equal(farAfter, false);

      // Catalog summary page 32 MUST stay under 8 KB even across ATM9's 33k+ items
      const catRes = await client.callTool('observe', { scope: 'catalog', kind: 'items', detail: 'summary', limit: 32 });
      const catBytes = Buffer.byteLength(JSON.stringify(catRes), 'utf8');
      assert.equal(catRes.catalog.detail, 'summary');
      assert.ok(catRes.catalog.total_matched > 1000, `Expected >1000 ATM9 items, got ${catRes.catalog.total_matched}`);
      assert.equal(catRes.catalog.has_more, true);
      assert.ok(catBytes < 8192, `ATM9 catalog summary exceeded 8 KB budget: ${catBytes} bytes`);

      // Ambiguous mod menu slot on functionalstorage:oak_1 pauses safely as ambiguous_slot without mutation
      const openDrawer = await client.callTool('plan_submit', {
        request_id: 'dual-atm9-open-drawer',
        steps: [
          { id: 'md', type: 'move_to', target: drawer, range: 2.5 },
          { id: 'od', type: 'open_container', pos: drawer },
        ],
      });
      const openSettled = await waitForJobSettled(client, { job_id: openDrawer.job_id }, { timeoutMs: 20000 });
      assert.equal(openSettled.status, 'completed');
      const drawerMenu = (await client.callTool('observe', { scope: 'menu' })).menu;
      assert.equal(drawerMenu.menu_open, true);
      const ambigClick = await client.callTool('plan_submit', {
        request_id: 'dual-atm9-ambig-slot',
        steps: [
          { id: 'mc', type: 'menu_click', slot_index: 0, button: 0, click_type: 'QUICK_MOVE', expected_menu_gen: drawerMenu.menu_generation },
        ],
      });
      const ambigSettled = await waitForJobSettled(client, { job_id: ambigClick.job_id }, { timeoutMs: 20000 });
      assert.equal(ambigSettled.status, 'paused');
      assert.equal(ambigSettled.pause_reason, 'ambiguous_slot');

      // Stage 6 ATM9 checks: 3-question mod recipe lookup, observe(blocks/schematic) without loading far chunks, non-menu use_block
      const modRecipe = (await client.callTool('observe', {
        scope: 'recipes',
        item_filter: 'functionalstorage:oak_1',
        requested_count: 1,
      })).recipe_check;
      assert.equal(modRecipe.recipe_exists, true, `Expected ATM9 recipe for functionalstorage:oak_1, got ${JSON.stringify(modRecipe)}`);
      assert.equal(modRecipe.ingredients_ready, false);
      assert.equal(typeof modRecipe.workstation_required, 'string');
      assert.equal(typeof modRecipe.craftable_here, 'boolean');

      const atm9Ore = { x: 4, y: 60, z: 2 };
      const atm9Door = { x: 2, y: 64, z: 2 };
      await harness.setBlocks([
        { pos: atm9Ore, block_id: 'minecraft:iron_ore' },
        { pos: atm9Door, block_id: 'minecraft:oak_door', facing: 'west', half: 'lower', open: false },
        { pos: { x: atm9Door.x, y: 65, z: atm9Door.z }, block_id: 'minecraft:oak_door', facing: 'west', half: 'upper', open: false },
      ]);
      const atm9Scan = (await client.callTool('observe', { scope: 'blocks', tag: 'forge:ores', radius: 8, vertical_radius: 8 })).blocks;
      assert.ok(atm9Scan.blocks.some(b => posKey(b.pos) === posKey(atm9Ore)), `Expected ATM9 ore scan match: ${JSON.stringify(atm9Scan)}`);
      const atm9Schem = (await client.callTool('observe', { scope: 'schematic', radius: 3, include_terrain: true, include_menu: false })).schematic;
      assert.ok(atm9Schem.terrain_ascii && atm9Schem.terrain_ascii.length > 0);
      assert.equal((await harness.inspectTruth({ chunk_coords: [{ cx: 500, cz: 500 }] })).chunks['500,500'].loaded, false);

      const useDoor = await client.callTool('plan_submit', {
        request_id: 'dual-atm9-use-door',
        steps: [
          { id: 'ud', type: 'use_block', pos: atm9Door, face: 'west', hand: 'main_hand' },
        ],
      });
      const doorSettled = await waitForJobSettled(client, { job_id: useDoor.job_id }, { timeoutMs: 20000 });
      assert.equal(doorSettled.status, 'completed', `ATM9 use_block failed: ${JSON.stringify(doorSettled)}`);
      assert.equal(doorSettled.receipt.effects, 'confirmed');
      assert.equal((await harness.inspectTruth({ container_positions: [atm9Door] })).containers[posKey(atm9Door)].open, true);
    },
  });
});

test('DUAL-04 original clean Forge and ATM9 directories (including saves/worlds) remain completely untouched', () => {
  assert.ok(cleanBeforeSnap && atm9BeforeSnap, 'DUAL-01 baseline snapshots missing');
  assertDirectoryUnchanged(cleanForgeDir, cleanBeforeSnap, 'clean-forge-dir');
  assertDirectoryUnchanged(atm9CopyDir, atm9BeforeSnap, 'atm9-copy-dir');
});
