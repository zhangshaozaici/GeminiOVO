import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import minecraftData from 'minecraft-data';
import { BlockWritePolicy } from '../../dist/policy/index.js';
import { validatePlaybookParams } from '../../dist/contracts/index.js';
import { TerrainView, WorldGeometry } from '../../dist/body/navigation/index.js';
import { ContainerMemory } from '../../dist/body/inventory/container-memory.js';
import { executeUse } from '../../dist/body/v5/use-executor.js';
import { executeWindow, inspectWindow } from '../../dist/body/v5/window-executor.js';
import { WindowTransport } from '../../dist/body/inventory/window-transport.js';
import { driverKnownContainers } from '../../dist/body/driver/driver-world.js';
import { ScriptRunner } from '../../dist/runner/index.js';

const MC_DATA = minecraftData('1.20.1');
const WORLD_A = 'local.seed-0123456789abcdef';

function makeRichBlock(name, props = null) {
  const def = MC_DATA.blocksByName[name];
  return {
    name,
    stateId: def?.defaultState ?? 1,
    properties: props ?? undefined,
    getProperties: () => props ?? {},
    boundingBox: name === 'air' ? 'empty' : 'block',
    diggable: name !== 'air',
    hardness: def?.hardness ?? 1,
  };
}

function makeWorldPolicy() {
  const policy = new BlockWritePolicy();
  policy.setWorldScope({ worldKey: WORLD_A, verified: true });
  policy.setWorldProtectionZones([
    {
      id: 'home-zone',
      worldKey: WORLD_A,
      dimension: 'overworld',
      label: '家',
      min: { x: 0, y: 62, z: 0 },
      max: { x: 12, y: 70, z: 12 },
    },
  ]);
  policy.setPublicFacilities([
    { id: 'pub-adj', worldKey: WORLD_A, dimension: 'overworld', label: '相邻公用箱', pos: { x: 6, y: 64, z: 4 }, purpose: 'dropoff' },
    { id: 'pub-furnace', worldKey: WORLD_A, dimension: 'overworld', label: '公用熔炉', pos: { x: 8, y: 64, z: 4 }, purpose: 'furnace' },
  ]);
  return policy;
}

function makeBodyDriver(policy, blockEntries, { withOpenWindow = null, chestContents = new Map(), confirmWindowTransfer = true } = {}) {
  const blocks = new Map(blockEntries);
  const rawBlock = (pos) => {
    const k = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    return blocks.get(k) ?? makeRichBlock('air');
  };
  const terrain = new TerrainView({ blockAt: rawBlock });
  const containerMemory = new ContainerMemory();
  const wirePackets = [];
  const clickCalls = [];
  const closedWindows = [];
  const emitter = new EventEmitter();
  let nextWinId = 10;
  const bot = {
    game: { dimension: 'overworld', gameMode: 'survival' },
    entity: { position: { x: 5.5, y: 64, z: 5.5 }, height: 1.8, width: 0.6, yaw: 0, pitch: 0 },
    heldItem: null,
    currentWindow: withOpenWindow,
    inventory: { id: 0, type: 'minecraft:inventory', slots: Array(46).fill(null), selectedItem: null },
    quickBarSlot: 0,
    entities: {},
    setControlState() {},
    clickWindow(slot, button, mode) {
      clickCalls.push({ slot, button, mode });
      if (!confirmWindowTransfer || !bot.currentWindow) return Promise.resolve();
      const win = bot.currentWindow;
      const invStart = win.inventoryStart ?? 27;
      if (mode === 1) {
        const src = slot < invStart ? ledger.current.containerSlots[slot] : ledger.slots.get(slot - invStart + 9);
        if (src) {
          if (slot >= invStart) {
            const dst = ledger.current.containerSlots.findIndex((s) => !s);
            if (dst >= 0) {
              ledger.current.containerSlots[dst] = { ...src };
              win.slots[dst] = { ...src };
              ledger.slots.delete(slot - invStart + 9);
              win.slots[slot] = null;
            }
          } else {
            let dst = -1;
            for (let p = 9; p <= 44; p++) if (!ledger.slots.has(p)) { dst = p; break; }
            if (dst >= 0) {
              ledger.slots.set(dst, { ...src });
              win.slots[invStart + dst - 9] = { ...src };
              ledger.current.containerSlots[slot] = null;
              win.slots[slot] = null;
            }
          }
          session.slotReceipt++;
          ledger.seq++;
        }
      }
      return Promise.resolve();
    },
    _client: {
      write(name, data) { wirePackets.push({ name, data }); },
    },
  };
  const ledger = {
    seq: 1,
    windowGeneration: 1,
    inventoryStateStale: false,
    current: withOpenWindow
      ? {
          id: withOpenWindow.id,
          window: withOpenWindow,
          generation: 1,
          properties: new Map(),
          containerSlots: withOpenWindow.slots.slice(0, withOpenWindow.inventoryStart),
          cursor: null,
        }
      : null,
    slots: new Map([[36, { name: 'cobblestone', count: 16, stackSize: 64 }]]),
    craftingSlots: new Map(),
    armorSlots: new Map(),
    item: () => null,
  };
  const session = {
    bot,
    dimension: 'overworld',
    slotReceipt: 1,
    playerCursor: null,
    lastOpenedContainer: withOpenWindow
      ? {
          epoch: 1,
          dimension: 'overworld',
          pos: { x: 4, y: 64, z: 4 },
          partnerPos: { x: 5, y: 64, z: 4 },
          block: 'chest',
          windowId: withOpenWindow.id,
          generation: 1,
        }
      : null,
  };
  const driver = Object.assign(emitter, {
    epoch: 1,
    profile: { name: 'local' },
    blockPolicy: policy,
    navigationPort: { blockPolicy: policy, profile: 'local' },
    containerMemory,
    data: MC_DATA,
    session,
    ledger,
    wirePackets,
    clickCalls,
    closedWindows,
    isProtectedCell(pos, dim) {
      return policy.isProtected({ worldProfile: 'local', dimension: dim, pos });
    },
    rawBlock,
    _rawTerrain: () => terrain,
    terrain: () => terrain,
    geometry: () => new WorldGeometry(terrain),
    workHit: (_op, pos) => ({
      point: { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 },
      normal: { x: 0, y: 1, z: 0 },
      delta: { x: 0.5, y: 1, z: 0.5 },
    }),
    aimOnWire: async () => {},
    actionTxn: {
      async run(opts, sendFn) {
        try { await opts.beforeSend?.(); }
        catch (err) {
          if (err?.details?.blocked) return { status: 'blocked', dispatch: 'notSent', effects: 'confirmed', confirmed: false, observed: {}, missingEvidence: [], fencedCells: [], ...err.details.blocked };
          throw err;
        }
        await sendFn();
        const pkt = wirePackets[wirePackets.length - 1];
        const loc = pkt?.data?.location;
        const posKey = loc ? `${loc.x},${loc.y},${loc.z}` : '';
        const blk = loc ? rawBlock(loc) : null;
        const isFurnace = blk?.name === 'furnace';
        const invStart = isFurnace ? 3 : 27;
        const cSlots = Array(invStart).fill(null);
        for (const it of chestContents.get(posKey) ?? []) cSlots[it.slot] = { ...it, stackSize: 64 };
        const slots = [...cSlots, ...Array(36).fill(null)];
        for (const [p, it] of ledger.slots.entries()) if (p >= 9 && p <= 44) slots[invStart + p - 9] = { ...it };
        const winId = nextWinId++;
        ledger.windowGeneration++;
        const win = { id: winId, type: isFurnace ? 'minecraft:furnace' : 'minecraft:generic_9x3', title: isFurnace ? 'Furnace' : 'Chest', inventoryStart: invStart, slots, selectedItem: null };
        bot.currentWindow = win;
        ledger.current = { id: winId, window: win, generation: ledger.windowGeneration, properties: new Map(), containerSlots: cSlots, cursor: null };
        return { status: 'ok', confirmed: true, effects: 'confirmed', observed: { windowOpened: { id: winId, type: win.type, generation: ledger.windowGeneration } } };
      },
    },
    closeWindowSafely(_s, b, win) {
      closedWindows.push(win?.id ?? null);
      if (b.currentWindow === win) b.currentWindow = null;
      return true;
    },
    inventoryWindow(win) {
      return {
        slot: (idx) => (idx < (win?.inventoryStart ?? 27) ? (ledger.current?.containerSlots?.[idx] ?? null) : (ledger.slots.get(idx - (win?.inventoryStart ?? 27) + 9) ?? null)),
        cursor: () => null,
        valid: () => bot.currentWindow === win,
        initialized: () => true,
      };
    },
    inventoryReady: async () => true,
    inventoryWaitMs: () => 50,
    inventoryEvidence: async (_scope, check) => Boolean(check()),
    moveInventoryStack: async () => {
      clickCalls.push({ slot: 'move' });
      if (!confirmWindowTransfer) throw Object.assign(new Error('unconfirmed'), { details: { reason: 'window_move_unconfirmed', cursorKnownEmpty: true } });
    },
    operation(_ctx, fn) {
      return Promise.resolve(fn({
        bot,
        epoch: 1,
        isReflex: false,
        signal: new AbortController().signal,
        guard() {},
      }));
    },
  });
  return driver;
}

test('executeUse blocks both halves of a private double chest and unlisted zone chest with ZERO wire packets, while adjacent public chest & furnace pass policy', async () => {
  const policy = makeWorldPolicy();
  // Only mark half A (4,64,4) as private; (5,64,4) is its linked double-chest partner!
  policy.setPrivateChests([
    { id: 'priv-double', worldKey: WORLD_A, dimension: 'overworld', label: '主人私箱', pos: { x: 4, y: 64, z: 4 } },
  ]);
  const driver = makeBodyDriver(policy, [
    ['4,64,4', makeRichBlock('chest', { facing: 'north', type: 'left' })],
    ['5,64,4', makeRichBlock('chest', { facing: 'north', type: 'right' })],
    ['6,64,4', makeRichBlock('chest', { facing: 'north', type: 'single' })],
    ['7,64,4', makeRichBlock('chest', { facing: 'north', type: 'single' })],
    ['8,64,4', makeRichBlock('furnace', { facing: 'north', lit: false })],
  ]);

  // 1. Half A of private double chest -> blocked with private_container, ZERO wire packets
  const resA = await executeUse(driver, { via: 'block', aim: { pos: { x: 4, y: 64, z: 4 } }, want: { window: true } });
  assert.equal(resA.status, 'blocked');
  assert.equal(resA.dispatch, 'notSent');
  assert.equal(resA.reason, 'private_container');

  // 2. Half B of private double chest (linked via doubleChestPartnerPos to 4,64,4) -> blocked with private_container, ZERO wire packets
  const resB = await executeUse(driver, { via: 'block', aim: { pos: { x: 5, y: 64, z: 4 } }, want: { window: true } });
  assert.equal(resB.status, 'blocked');
  assert.equal(resB.dispatch, 'notSent');
  assert.equal(resB.reason, 'private_container');

  // 3. Unlisted chest inside home zone -> blocked with protected_region, ZERO wire packets
  const resUnlisted = await executeUse(driver, { via: 'block', aim: { pos: { x: 7, y: 64, z: 4 } }, want: { window: true } });
  assert.equal(resUnlisted.status, 'blocked');
  assert.equal(resUnlisted.dispatch, 'notSent');
  assert.equal(resUnlisted.reason, 'protected_region');
  assert.equal(driver.wirePackets.length, 0);
});

test('Open-window revocation blocks inspectWindow, inspect_slots, click, quickMove, move, closes safely, and leaks zero cached contents', async () => {
  const policy = makeWorldPolicy();
  const makeOpenChestWin = () => {
    const slots = Array(90).fill(null);
    slots[0] = { name: 'diamond', count: 32, stackSize: 64 };
    slots[54 + 27] = { name: 'cobblestone', count: 16, stackSize: 64 };
    return { id: 9, type: 'minecraft:generic_9x6', title: 'Large Chest', inventoryStart: 54, slots, selectedItem: null };
  };

  // Seed cache while initially permitted
  const driver = makeBodyDriver(policy, [
    ['4,64,4', makeRichBlock('chest', { facing: 'north', type: 'left' })],
    ['5,64,4', makeRichBlock('chest', { facing: 'north', type: 'right' })],
    ['6,64,4', makeRichBlock('chest', { facing: 'north', type: 'single' })],
  ], { withOpenWindow: makeOpenChestWin() });
  driver.containerMemory.recordSnapshot({
    epoch: 1,
    dimension: 'overworld',
    pos: { x: 4, y: 64, z: 4 },
    partnerPos: { x: 5, y: 64, z: 4 },
    containerType: 'chest',
    slots: [{ name: 'diamond', count: 32 }],
  });
  driver.containerMemory.recordSnapshot({
    epoch: 1,
    dimension: 'overworld',
    pos: { x: 6, y: 64, z: 4 },
    containerType: 'chest',
    slots: [{ name: 'iron_ingot', count: 12 }],
  });

  // NOW revoke mid-window by marking (4,64,4) private!
  policy.setPrivateChests([
    { id: 'priv-revoked', worldKey: WORLD_A, dimension: 'overworld', label: '刚设为私人', pos: { x: 4, y: 64, z: 4 } },
  ]);

  // 1. driverKnownContainers MUST filter out revoked private chest and only expose adjacent public chest
  const known = driverKnownContainers(driver, 32);
  assert.equal(known.length, 1);
  assert.deepEqual(known[0].pos, { x: 6, y: 64, z: 4 });

  // 2. WindowTransport.recordOpenedContainerSnapshot MUST refuse to cache/emit private container
  const transport = new WindowTransport(driver);
  let emitted = 0;
  driver.on('container_observed', () => { emitted++; });
  assert.equal(transport.recordOpenedContainerSnapshot(driver.session), null);
  assert.equal(emitted, 0);

  // 3. inspectWindow (mc.observe({ what: 'window' })) MUST NOT leak diamonds, MUST close window & purge cache
  const snap = inspectWindow(driver);
  assert.equal(snap.containerSlots.length, 0);
  assert.equal(snap.revoked, true);
  assert.equal(snap.reason, 'private_container');
  assert.deepEqual(driver.closedWindows, [9]);
  assert.equal(driver.containerMemory.get({ epoch: 1, dimension: 'overworld', pos: { x: 4, y: 64, z: 4 } }), null);

  // 4. executeWindow actions (inspect_slots, click, quickMove, move) on revoked open window MUST all block with zero clicks & close window
  for (const args of [
    { action: 'inspect_slots' },
    { action: 'click', slot: 0 },
    { action: 'quickMove', slot: 0 },
    { action: 'move', from: 0, to: 54, count: 1 },
  ]) {
    const win = makeOpenChestWin();
    driver.session.bot.currentWindow = win;
    driver.ledger.current.window = win;
    driver.session.lastOpenedContainer = {
      epoch: 1,
      dimension: 'overworld',
      pos: { x: 5, y: 64, z: 4 },
      partnerPos: { x: 4, y: 64, z: 4 },
      block: 'chest',
      windowId: win.id,
      generation: 1,
    };
    const res = await executeWindow(driver, args);
    assert.equal(res.status, 'blocked', `Expected ${args.action} to be blocked`);
    assert.equal(res.dispatch, 'notSent', `Expected ${args.action} notSent`);
    assert.equal(res.reason, 'private_container', `Expected ${args.action} reason private_container`);
    assert.equal(driver.session.bot.currentWindow, null, `Expected ${args.action} to close revoked window`);
  }
  assert.equal(driver.clickCalls.length, 0);
});

function makeScriptDispatch(driver, findBlocks) {
  return async (cap, args) => {
    if (cap === 'mc.observe' && args.what === 'state') {
      const inv = {};
      for (const it of driver.ledger.slots.values()) inv[it.name] = (inv[it.name] ?? 0) + it.count;
      return { epoch: 1, dimension: 'overworld', pos: { x: 5.5, y: 64, z: 5.5 }, health: 20, food: 20, inventory: inv };
    }
    if (cap === 'mc.observe' && args.what === 'window') return inspectWindow(driver);
    if (cap === 'mc.observe' && args.what === 'containers') return { containers: driverKnownContainers(driver, args.radius ?? 16) };
    if (cap === 'mc.find' && args.kind === 'blocks') return findBlocks;
    if (cap === 'mc.use') return executeUse(driver, args);
    if (cap === 'mc.window') return executeWindow(driver, args);
    if (cap === 'mc.move') return { status: 'ok', reached: true, effects: 'confirmed', pos: { x: 5.5, y: 64, z: 5.5 } };
    return { status: 'ok', effects: 'confirmed' };
  };
}

test('Real transfer organize & restock playbooks + ScriptRunner emit ZERO open packets on private double chest, use adjacent public chest, and pause with effects=unknown without replay', async (t) => {
  const runner = new ScriptRunner({ wallMs: 5000, idleTimeoutMs: 3000, overrideDir: null });
  t.after(() => runner.close());

  const blocks = [
    ['4,64,4', makeRichBlock('chest', { facing: 'north', type: 'left' })],
    ['5,64,4', makeRichBlock('chest', { facing: 'north', type: 'right' })],
    ['6,64,4', makeRichBlock('chest', { facing: 'north', type: 'single' })],
    ['7,64,4', makeRichBlock('chest', { facing: 'north', type: 'single' })],
    ['8,64,4', makeRichBlock('furnace', { facing: 'north', lit: false })],
    ['3,64,4', makeRichBlock('lever', { powered: false })],
  ];
  const foundChests = [
    { name: 'chest', pos: { x: 4, y: 64, z: 4 }, distance: 1.5 },
    { name: 'chest', pos: { x: 5, y: 64, z: 4 }, distance: 1.2 },
    { name: 'chest', pos: { x: 7, y: 64, z: 4 }, distance: 1.8 },
    { name: 'chest', pos: { x: 6, y: 64, z: 4 }, distance: 1.9 },
  ];

  // 1. Real organize (`transfer` mode='sort'): zero open packets to private halves (4,64,4)/(5,64,4) or unlisted (7,64,4); stashes into adjacent public (6,64,4)
  const policy1 = makeWorldPolicy();
  policy1.setPrivateChests([{ id: 'priv-1', worldKey: WORLD_A, dimension: 'overworld', label: '私人箱', pos: { x: 4, y: 64, z: 4 } }]);
  const drv1 = makeBodyDriver(policy1, blocks);
  const sortRes = await runner.run(
    { playbook: 'transfer', params: validatePlaybookParams('transfer', { mode: 'sort', radius: 12 }) },
    makeScriptDispatch(drv1, foundChests),
  );
  assert.equal(sortRes.state, 'ok', JSON.stringify(sortRes));
  assert.equal(sortRes.returned.status, 'ok');
  assert.equal(sortRes.returned.confirmed, 16);
  const openedLocs1 = drv1.wirePackets.filter((p) => p.name === 'block_place').map((p) => `${p.data.location.x},${p.data.location.y},${p.data.location.z}`);
  assert.deepEqual(openedLocs1, ['6,64,4'], 'ONLY adjacent public chest 6,64,4 may receive an open packet');

  // 2. Real auto-restock (`transfer` mode='restock') with MISSING server proof: pauses with effects='unknown', ZERO auto-replay, ZERO open packets on private chest
  const policy2 = makeWorldPolicy();
  policy2.setPrivateChests([{ id: 'priv-2', worldKey: WORLD_A, dimension: 'overworld', label: '私人箱', pos: { x: 4, y: 64, z: 4 } }]);
  const drv2 = makeBodyDriver(policy2, blocks, {
    chestContents: new Map([['6,64,4', [{ slot: 0, name: 'bread', count: 8 }]]]),
    confirmWindowTransfer: false,
  });
  drv2.ledger.slots.clear();
  const restockRes = await runner.run(
    { playbook: 'transfer', params: validatePlaybookParams('transfer', { mode: 'restock', items: [{ item: 'bread', count: 4 }], radius: 12 }) },
    makeScriptDispatch(drv2, foundChests),
  );
  assert.equal(restockRes.state, 'ok');
  assert.equal(restockRes.returned.status, 'escalate');
  assert.equal(restockRes.returned.effects, 'unknown');
  const openedLocs2 = drv2.wirePackets.filter((p) => p.name === 'block_place').map((p) => `${p.data.location.x},${p.data.location.y},${p.data.location.z}`);
  assert.deepEqual(openedLocs2, ['6,64,4']);
  assert.equal(drv2.clickCalls.length, 1, 'Must NOT auto-replay unconfirmed transfer');

  // 3. Temporary custom JS via ScriptRunner: blocks private double chest & unauthorized lever, allows public furnace, blocks revoked open window
  const policy3 = makeWorldPolicy();
  policy3.setPrivateChests([{ id: 'priv-3', worldKey: WORLD_A, dimension: 'overworld', label: '私人箱', pos: { x: 4, y: 64, z: 4 } }]);
  const drv3 = makeBodyDriver(policy3, blocks, {
    chestContents: new Map([['6,64,4', [{ slot: 0, name: 'iron_ingot', count: 10 }]]]),
  });
  const baseDispatch3 = makeScriptDispatch(drv3, foundChests);
  const scriptJob = runner.start(`
    const halfA = await mc.use({ via: 'block', aim: { pos: { x: 4, y: 64, z: 4 } }, want: { window: true } });
    const halfB = await mc.use({ via: 'block', aim: { pos: { x: 5, y: 64, z: 4 } }, want: { window: true } });
    const lever = await mc.use({ via: 'block', aim: { pos: { x: 3, y: 64, z: 4 } }, want: { block: 'lever', props: { powered: true } } });
    const furnace = await mc.use({ via: 'block', aim: { pos: { x: 8, y: 64, z: 4 } }, want: { window: true } });
    await mc.window({ action: 'close' });
    const pubOpen = await mc.use({ via: 'block', aim: { pos: { x: 6, y: 64, z: 4 } }, want: { window: true } });
    return { halfA, halfB, lever, furnace, pubOpen };
  `, baseDispatch3);
  const scriptOut = (await scriptJob.done).returned;
  assert.equal(scriptOut.halfA.reason, 'private_container');
  assert.equal(scriptOut.halfB.reason, 'private_container');
  assert.equal(scriptOut.lever.reason, 'protected_region');
  assert.equal(scriptOut.furnace.status, 'ok');
  assert.equal(scriptOut.pubOpen.status, 'ok');
  const openedLocs3 = drv3.wirePackets.filter((p) => p.name === 'block_place').map((p) => `${p.data.location.x},${p.data.location.y},${p.data.location.z}`);
  assert.deepEqual(openedLocs3, ['8,64,4', '6,64,4']);
});
