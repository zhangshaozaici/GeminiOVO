import assert from 'node:assert/strict';
import test from 'node:test';
import { validateCapabilityArgs } from '../../dist/contracts/capabilities.js';
import { validatePlaybookParams } from '../../dist/contracts/playbooks.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { DaemonCore } from '../../dist/daemon/index.js';
import { ScriptRunner } from '../../dist/runner/index.js';
import {
  BucketWireWorld,
  ProtocolWorld,
  ciScale,
  data,
  point as p,
  protocolStack,
  until,
  withFailureTimeline,
} from './fixtures/protocol-763-server.js';

const key = ({ x, y, z }) => `${x},${y},${z}`;
const air = 'air';
const ok = (fields = {}) => ({ status: 'ok', effects: 'confirmed', ...fields });
const SEED_BLOCKS = {
  wheat_seeds: 'wheat', carrot: 'carrots', potato: 'potatoes', beetroot_seeds: 'beetroots',
  pumpkin_seeds: 'pumpkin_stem', melon_seeds: 'melon_stem', sugar_cane: 'sugar_cane', nether_wart: 'nether_wart',
};

// --- Adaptive mining pipeline (from adaptive-mining.test.js) ---

const quotas = { raw_iron: 64, raw_gold: 64, diamond: 32 };
const reserve = { raw_iron: 56, raw_gold: 56, diamond: 24 };
const ore = { raw_iron: 'deepslate_iron_ore', raw_gold: 'deepslate_gold_ore', diamond: 'deepslate_diamond_ore' };

class MiningBody extends FakeBodyAdapter {
  chestId = 0;
  chestAt(at) { return this.containers.get(`${this.profile}:${this.dimension()}:${key(at)}`); }

  async use(args, ctx) {
    const receipt = await super.use(args, ctx);
    if (receipt.status !== 'ok' || !args.want?.window) return receipt;
    const at = args.aim.pos;
    this.openChest = this.chestAt(at);
    assert.ok(this.openChest && this.blockAt(at) === 'chest');
    assert.ok(Math.hypot(this.pos.x - at.x, this.pos.y - at.y, this.pos.z - at.z) < 4.4);
    this.slotLedger.open(++this.chestId);
    return { ...receipt, window: { id: this.chestId, generation: this.slotLedger.windowGeneration, family: 'chest' } };
  }

  inspectWindow() {
    const win = super.inspectWindow();
    if (!this.openChest || win.isPlayerInventory) return win;
    return {
      ...win, inventoryStart: 27, slotCount: 63,
      containerSlots: [...this.openChest].map(([slot, item]) => ({ ...item, slot })),
      playerSlots: win.playerSlots.filter((s) => s.slot >= 9 && s.slot <= 44).map((s) => ({ ...s, windowSlot: s.slot + 18 })),
    };
  }

  window(args, ctx) {
    if (!this.openChest || !['quickMove', 'move'].includes(args.action)) {
      const receipt = super.window(args, ctx);
      if (receipt.closed) { this.openChest = null; this.slotLedger.inventoryStateStale = false; }
      return receipt;
    }
    ctx.guard();
    const { id, windowGeneration, playerSlots, containerSlots } = this.inspectWindow();
    assert.equal(args.windowId, id);
    assert.equal(args.generation, windowGeneration);
    const from = args.slot ?? args.from, depositing = from >= 27;
    const item = depositing ? playerSlots.find((s) => s.windowSlot === from) : containerSlots.find((s) => s.slot === from);
    assert.equal(item?.count, 1);
    const read = (slot) => (slot < 27 ? this.openChest.get(slot) : this.slotLedger.slots.get(slot - 18));
    const start = depositing ? 0 : 27, end = depositing ? 27 : 63;
    let to = args.to ?? start;
    if (args.to === undefined) while (to < end && read(to)) to++;
    assert.ok(to >= start && to < end && !read(to));
    const source = read(from);
    const before = { ...source, slot: from }, after = { ...source, slot: to };
    const playerSlot = (depositing ? from : to) - 18, chestSlot = depositing ? to : from;
    if (depositing) {
      this.slotLedger.slots.delete(playerSlot);
      this.openChest.set(chestSlot, after);
    } else {
      this.openChest.delete(chestSlot);
      this.slotLedger.slots.set(playerSlot, { ...source, slot: playerSlot });
    }
    this.inventory[item.name] = (this.inventory[item.name] ?? 0) + (depositing ? -1 : 1);
    this.emit('serverInventory', { epoch: this.epoch, seq: ++this.invSeq });
    return {
      status: 'ok', dispatch: 'sent', effects: 'confirmed', action: args.action, count: 1,
      changedSlots: [{ slot: from, before, after: null }, { slot: to, before: null, after }],
    };
  }
}

function miningWorld() {
  const slots = {
    9: { name: 'dirt', count: 48 }, 10: { name: 'granite', count: 32 }, 11: { name: 'oak_planks', count: 16 },
    12: { name: 'stick', count: 8 }, 36: { name: 'iron_pickaxe', count: 1, damage: 241 },
  };
  Object.entries(reserve).forEach(([name, count], i) => { slots[13 + i] = { name, count }; });
  for (let i = 9; i <= 41; i++) slots[i] ??= { name: 'arrow', count: 64 };
  const body = new MiningBody({ position: p(0.5, -51, 0.5), inventorySlots: slots, navigationMode: 'engine' });
  for (let x = -7; x <= 20; x++) for (let z = -6; z <= 6; z++) for (let y = -55; y <= -47; y++) body.setBlock(p(x, y, z), 'deepslate');
  for (let x = -5; x <= 3; x++) for (const y of [-51, -50]) body.setBlock(p(x, y, 0), 'air');
  for (let x = 6; x <= 16; x++) for (let z = -4; z <= 4; z++) for (let y = -54; y <= -49; y++) body.setBlock(p(x, y, z), 'air');
  const supply = p(2, -51, 1), chest = p(7, -54, 2);
  body.setBlock(supply, 'chest');
  body.setBlock(chest, 'chest');
  body.setBlock(p(8, -54, 2), 'crafting_table');
  const veins = {};
  for (const [index, [item, block]] of Object.entries(ore).entries()) {
    veins[item] = Array.from({ length: 9 }, (_, i) => p(7 + i, -53, [-5, 5, -5][index]));
    if (item === 'diamond') veins[item] = veins[item].map((pos) => p(pos.x, -52, pos.z));
    for (const at of veins[item]) body.setBlock(at, block);
  }
  return { body, supply, chest, veins };
}

test('adaptive mining pipeline reaches all three stocks through confirmed work, reflexes and recovery', { timeout: ciScale(45_000) }, async (t) => {
  const { body, supply, chest, veins } = miningWorld();
  const runner = new ScriptRunner({ overrideDir: null });
  const core = new DaemonCore({ body, runner, ownerAck: false, ambientChat: false });
  t.after(() => core.close());
  await withFailureTimeline(t, { core }, async () => {
    await core.call('connect', { profile: 'local' });
    body.setContainer(supply, [{ name: 'iron_pickaxe', count: 1 }]);
    body.setContainer(chest, []);
    const container = (at) => [...body.chestAt(at).values()];
    assert.equal(body.tacticalFrame().terrain.mode, 'enclosed');
    assert.equal(body.snapshot().emptySlots, 3);

    const segments = [], start = runner.start.bind(runner);
    t.mock.method(runner, 'start', (...args) => {
      const handle = start(...args);
      segments.push({ book: args[0].playbook, params: args[0].params, done: handle.done });
      return handle;
    });

    const pauses = [], combat = [], discarded = [], dug = [], moves = [], crafts = [], stash = [];
    let windowView;
    const execute = body.execute.bind(body);
    function pauseForCombat(cap, receipt, signal) {
      pauses.push(cap);
      const entityId = 1000 + pauses.length;
      body.entities.push({ id: entityId, name: 'zombie', type: 'mob', pos: { ...body.pos }, hp: 1 });
      return new Promise((resolveDone, reject) => {
        signal.addEventListener('abort', () => resolveDone({ ...receipt, status: 'partial', reason: 'aborted', dispatch: 'sent', effects: 'partial' }), { once: true });
        void core.runReflex({ id: 'mc.attack', args: { entityId }, targetId: entityId, tier: AUTONOMY_TIERS.COMBAT_DEFENSE, epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration }).then(() => {
          if (!signal.aborted) reject(new Error(`No ${cap} preemption`));
        }, reject);
      });
    }
    t.mock.method(body, 'execute', async (cap, args, ctx) => {
      const before = cap === 'mc.move' || cap === 'mc.drop' ? body.tacticalFrame() : null;
      const receipt = await execute(cap, args, ctx);
      if (cap === 'mc.attack' && ctx.isReflex) combat.push(receipt);
      if (cap === 'mc.drop' && receipt.count > 0) discarded.push({ receipt, before });
      if (cap === 'mc.move' && !ctx.isReflex) {
        moves.push({ args, before, receipt });
        if (receipt.edits?.broken > 0 && !pauses.includes(cap)) return pauseForCombat(cap, receipt, ctx.signal);
      }
      if (cap === 'mc.dig' && receipt.broken) {
        dug.push({ pos: args.pos, block: args.expectedBlock });
        if (args.expectedBlock === ore.diamond && !pauses.includes(cap) && (body.count('diamond') === 31 || dug.filter((d) => d.block === ore.diamond).length === 7)) {
          return pauseForCombat(cap, receipt, ctx.signal);
        }
      }
      if (cap === 'mc.observe' && args.what === 'window') windowView = receipt;
      if (cap === 'mc.window' && args.action === 'craft') crafts.push({ args, receipt });
      if (cap === 'mc.window' && ['move', 'quickMove'].includes(args.action)) {
        const source = windowView?.playerSlots?.find((slot) => slot.windowSlot === (args.slot ?? args.from));
        if (source?.name === 'wooden_pickaxe') stash.push({ source, args, receipt, window: windowView });
      }
      return receipt;
    });

    const result = await core.call('run_script', {
      request_id: 'adaptive-mining',
      pipeline: {
        op: 'start', silent: true, steps: [
          { id: 'room', playbook: 'transfer', params: { mode: 'make_room', minEmptySlots: 4, keepItems: ['oak_planks'], avoidHeading: { x: 1, z: 0 } } },
          { id: 'stock', playbook: 'gather', params: { quotas, basis: 'stock', workY: -54, route: 'wilderness', anchor: p(7.5, -54, 0.5), maxBreakBudget: 70, maxPlaceBudget: 0, minDurability: 10, allowToolCraft: false } },
          { id: 'craft', playbook: 'produce', params: { item: 'wooden_pickaxe', count: 2 } },
          { id: 'stash', playbook: 'transfer', params: { mode: 'stash', chestPos: chest, item: 'wooden_pickaxe', count: 2, strictCount: true } },
        ],
      },
    });
    assert.equal(result.plan_state, 'completed', JSON.stringify(result));
    assert.notEqual(result.effects, 'unknown');

    const outcomes = await Promise.all(segments.map((segment) => segment.done));
    assert.ok(outcomes.every((outcome) => outcome.state === 'ok' && outcome.effects !== 'unknown'));
    assert.ok(outcomes.every((outcome) => !JSON.stringify(outcome).includes('unconfirmed_effect')));
    assert.equal(outcomes.filter((outcome) => outcome.returned?.reason === 'paused_by_reflex').length, 2);
    assert.deepEqual(pauses, ['mc.move', 'mc.dig']);
    assert.equal(combat.filter((receipt) => receipt.killed).length, 2);
    assert.ok(segments.some(({ book, params }) => book === 'sustain' && params.minDurability >= 10 && params.maxCrafts === 0));
    assert.equal(container(supply).length, 0);
    assert.deepEqual(discarded.map(({ receipt }) => receipt.item), ['dirt']);
    for (const { receipt, before } of discarded) {
      assert.equal(before.terrain.mode, 'enclosed');
      assert.equal(before.terrain.headroom, 1);
      assert.ok(body.excludedDropIds.has(receipt.entityId));
      assert.equal(body.count(receipt.item), 0);
    }
    assert.ok(moves.some(({ before, args, receipt }) => before.terrain.mode === 'enclosed' && args.route === 'wilderness' && args.maxPlace === 0 && receipt.pos.y < before.pose.y && receipt.edits.broken > 0));
    assert.ok(moves.some(({ before, args, receipt }) => before.terrain.mode === 'open' && Math.floor(before.pose.y) === -54 && args.work?.op === 'dig' && receipt.coveredIds.length > 0));
    assert.deepEqual(Object.fromEntries(Object.keys(quotas).map((item) => [item, body.count(item)])), quotas);
    assert.equal(dug.length, 24);
    assert.equal(new Set(dug.map(({ pos }) => key(pos))).size, 24);
    for (const cells of Object.values(veins)) assert.equal(cells.filter((at) => body.blockAt(at) === 'air').length, 8);
    assert.deepEqual(crafts.map(({ args }) => [args.item, args.count, args.useTable]), [['wooden_pickaxe', 2, true]]);
    assert.equal(crafts[0].receipt.crafted, 2);
    assert.equal(stash.length, 2);
    for (const { source, args, receipt, window } of stash) {
      assert.notEqual(source.slot, source.windowSlot);
      assert.equal(args.windowId, window.id);
      assert.ok(receipt.changedSlots.some((c) => c.slot === source.windowSlot && c.before.name === 'wooden_pickaxe' && !c.after));
      assert.ok(receipt.changedSlots.some((c) => c.slot < window.inventoryStart && c.after.name === 'wooden_pickaxe'));
    }
    assert.equal(body.count('wooden_pickaxe'), 0);
    assert.equal(container(chest).filter((slot) => slot.name === 'wooden_pickaxe').length, 2);
    const { smoothness, tokens_and_payload: { script_source } } = core.metricsSnapshot();
    assert.equal(script_source.inline_jobs, 0);
    assert.equal(script_source.pipeline_jobs, 1);
    assert.equal(smoothness.foreground.inline.steps, 0);
    assert.equal(smoothness.foreground.playbook.steps, 4);
    assert.equal(smoothness.foreground.playbook.failed_steps, 0);
  });
});

test('763 pillar support lost before apex is replanned without unconfirmed placement', { timeout: ciScale(30_000) }, async (t) => {
  const world = new ProtocolWorld({ inventory: { cobblestone: 4, oak_log: 2 } });
  const support = p(0, 63, 0), pillar = p(0, 64, 0);
  world.setBlock(support, 'stone');
  world.setBlock(p(0, 62, 0), 'stone');
  const stack = await protocolStack(world);
  t.after(() => stack.close());
  await withFailureTimeline(t, stack, async () => {
    const { core } = stack;
    assert.equal((await core.call('connect', { profile: 'local' })).state, 'ready');
    const { driver } = stack, prepare = driver.prepareJumpPlacement.bind(driver);
    const placements = () => world.trace.filter((event) => event.dir === 'out' && event.name === 'block_place');
    let removedAt, restoredAt, failed;
    t.mock.method(driver, 'prepareJumpPlacement', async (op, hit, opts) => {
      if (removedAt !== undefined) return prepare(op, hit, opts);
      const changeSupport = () => {
        const y = op.bot.entity.position.y;
        if (removedAt === undefined && y > 64.1) {
          removedAt = y;
          world.setBlock(support, 'air');
        } else if (removedAt !== undefined && op.bot.entity.velocity.y < 0 && y > 64.2 && y < 64.8) {
          restoredAt = y;
          world.setBlock(support, 'stone');
          op.bot.off('physicsTick', changeSupport);
        }
      };
      op.bot.prependListener('physicsTick', changeSupport);
      try {
        return await prepare(op, hit, opts);
      } catch (err) {
        failed = err;
        assert.equal(err.code, 'OUT_OF_REACH');
        assert.equal(err.details.dispatch, 'notSent');
        assert.equal(err.details.jumpDispatched, true);
        assert.equal(placements().length, 0);
        throw err;
      } finally { op.bot.off('physicsTick', changeSupport); }
    });

    const result = await core.call('run_script', {
      request_id: 'pillar-replan',
      pipeline: {
        op: 'start', silent: true, steps: [
          { id: 'climb', playbook: 'travel', params: { to: p(0.5, 65, 0.5), intent: 'exact', range: 0.25, route: 'wilderness', maxBreak: 0, maxPlace: 1, allowPillar: true, allowBridge: false, timeoutMs: ciScale(8000) } },
          { id: 'supplies', playbook: 'produce', params: { item: 'oak_planks', count: 8 } },
        ],
      },
    });
    assert.ok(removedAt > 64.1 && removedAt < 65);
    assert.ok(restoredAt > 64 && restoredAt < 65);
    assert.ok(failed);
    assert.equal(result.plan_state, 'completed', JSON.stringify(result));
    assert.notEqual(result.effects, 'unknown');
    assert.equal(placements().length, 1);
    assert.equal(world.block(pillar), 'cobblestone');
    assert.equal(world.count('cobblestone'), 3);
    assert.equal(world.count('oak_planks'), 8);
    assert.equal(core.metricsSnapshot().tokens_and_payload.script_source.inline_jobs, 0);
  });
});

// --- Playbooks survival & farming (from playbooks-survival.test.js) ---

class FarmWorld {
  blocks = new Map();
  inventory = { dirt: 64, water_bucket: 2, stone_hoe: 1, wheat_seeds: 80 };
  pos = p(0.5, 64, 0.5);
  calls = [];
  hold = null;

  at(pos) { return this.blocks.get(key(pos)) ?? { block: pos.y === 63 ? 'grass_block' : pos.y < 63 ? 'dirt' : air, properties: {} }; }
  set(pos, block, properties = {}) { this.blocks.set(key(pos), { block, properties }); }
  count(item) { return this.inventory[item] ?? 0; }
  exchange(from, to) { assert.ok(this.count(from) > 0); this.inventory[from]--; this.inventory[to] = this.count(to) + 1; }

  dispatch = (id, raw) => {
    const args = validateCapabilityArgs(id, raw);
    this.calls.push([id, args]);
    if (id === 'mc.observe') {
      if (args.what === 'state') return { pos: this.pos, food: 20, health: 20, inventory: { ...this.inventory }, equipment: { hand: this.hold }, emptySlots: 30 };
      if (args.what === 'blocks') return { blocks: args.positions.map((pos) => ({ pos, state: 'known', ...this.at(pos) })) };
      assert.equal(args.what, 'box');
      const { min, max, includeProps } = args;
      const palette = [], ids = new Map(), rle = [];
      for (let y = min.y; y <= max.y; y++) for (let z = min.z; z <= max.z; z++) for (let x = min.x; x <= max.x; x++) {
        const { block, properties } = this.at(p(x, y, z));
        const entry = includeProps ? { block, props: properties } : block;
        const k = JSON.stringify(entry);
        if (!ids.has(k)) { ids.set(k, palette.length); palette.push(entry); }
        const index = ids.get(k);
        if (rle.at(-1)?.[0] === index) rle.at(-1)[1]++;
        else rle.push([index, 1]);
      }
      return { min, max, palette, rle, complete: true };
    }
    if (id === 'mc.find') {
      if (args.kind === 'drops') return [];
      const names = args.names ?? [args.name];
      const origin = args.origin ?? this.pos;
      return [...this.blocks.entries()].flatMap(([k, { block, properties }]) => {
        const pos = p(...k.split(',').map(Number));
        const distance = Math.hypot(pos.x - origin.x, pos.y - origin.y, pos.z - origin.z);
        return names.includes(block) && distance <= args.radius &&
          Object.entries(args.props ?? {}).every(([field, value]) => properties[field] === value) ? [{ block, pos, distance }] : [];
      }).sort((a, b) => a.distance - b.distance).slice(0, args.limit);
    }
    if (id === 'mc.equip') {
      assert.ok(this.count(args.item) > 0, `equips owned ${args.item}`);
      this.hold = args.item;
      if (this.hold === 'wheat_seeds') this.seedStack = Math.min(64, this.count('wheat_seeds'));
      return ok({ equipped: true });
    }
    if (id === 'mc.move') {
      assert.equal(args.route, 'safe');
      const edits = { broken: 0, placed: 0 };
      if (args.awayFrom) { this.pos = p(args.awayFrom.x - 1.5, 64, args.awayFrom.z + 0.5); return ok({ reached: true, pos: this.pos, edits }); }
      const { targets } = args.work;
      const stands = [this.pos, ...targets.flatMap(({ x, z }) => [[1,0],[-1,0],[0,1],[0,-1]].map(([dx, dz]) => p(x + dx + 0.5, 64, z + dz + 0.5)))];
      const covers = (stand, target) => Math.hypot(stand.x - target.x - 0.5, stand.y + 1.62 - target.y - 0.5, stand.z - target.z - 0.5) < 4.2;
      const standable = ({ x, y, z }) => {
        const at = (dy) => this.at(p(Math.floor(x), y + dy, Math.floor(z))).block;
        return ![air, 'water'].includes(at(-1)) && !['dirt', 'water', 'lava'].includes(at(0));
      };
      const best = stands.filter(standable).map((pos) => ({ pos, covered: targets.filter((target) => covers(pos, target)) }))
        .filter(({ covered }) => covered.includes(targets[0])).sort((a, b) => b.covered.length - a.covered.length)[0];
      assert.ok(best);
      this.pos = best.pos;
      return ok({ reached: true, pos: this.pos, edits, selected: { id: key(targets[0]) }, coveredIds: best.covered.map(key) });
    }
    if (id === 'mc.dig') {
      const before = this.at(args.pos).block;
      assert.ok(['dirt', 'grass_block', 'wheat', 'pumpkin', 'melon', 'sugar_cane'].includes(before), before);
      this.set(args.pos, air);
      return ok({ broken: true, block: before, playerPos: this.pos });
    }
    if (id === 'mc.wait') {
      for (const at of this.pool ?? []) {
        const aboveSolid = this.at(p(at.x, at.y - 1, at.z)).block !== air;
        const adjacentSources = this.pool.filter((q) => Math.abs(q.x - at.x) + Math.abs(q.z - at.z) === 1 &&
          this.at(q).block === 'water' && this.at(q).properties.level === 0);
        if (aboveSolid && adjacentSources.length >= 2) this.set(at, 'water', { level: 0 });
      }
      return ok();
    }
    if (id === 'mc.use') {
      if (args.held === 'wheat_seeds' && this.seedStack === 0) return { ...ok(), status: 'blocked', dispatch: 'notSent', reason: 'held_item_mismatch' };
      assert.equal(args.held, this.hold);
      if (args.via === 'held') {
        const pos = args.aim.fluidSource, before = this.at(pos);
        if (args.held === 'bucket') {
          assert.equal(before.properties.level, 0);
          assert.ok(['water', 'lava'].includes(before.block));
          this.exchange('bucket', `${before.block}_bucket`);
          this.set(pos, air);
        } else {
          assert.ok(before.block === air || before.properties.level > 0);
          this.exchange(args.held, 'bucket');
          this.set(pos, args.held.replace('_bucket', ''), { level: 0 });
        }
        return ok({ confirmed: true, observed: { changedBlocks: [{ pos, afterState: this.at(pos).block }] } });
      }
      const at = args.aim.pos;
      if (args.held === 'stone_hoe') {
        assert.ok(['dirt', 'grass_block'].includes(this.at(at).block));
        assert.equal(this.at(p(at.x, at.y + 1, at.z)).block, air);
        this.set(at, 'farmland', { moisture: 0 });
      } else if (SEED_BLOCKS[args.held]) {
        if (args.held === 'sugar_cane') {
          assert.ok(['dirt', 'grass_block', 'sand'].includes(this.at(at).block));
          assert.ok([p(at.x + 1, at.y, at.z), p(at.x - 1, at.y, at.z), p(at.x, at.y, at.z + 1), p(at.x, at.y, at.z - 1)].some((pos) => this.at(pos).block === 'water'));
        } else assert.equal(this.at(at).block, args.held === 'nether_wart' ? 'soul_sand' : 'farmland');
        assert.equal(this.at(p(at.x, at.y + 1, at.z)).block, air);
        assert.ok(this.count(args.held) > 0);
        this.inventory[args.held]--;
        if (args.held === 'wheat_seeds') this.seedStack--;
        this.set(p(at.x, at.y + 1, at.z), SEED_BLOCKS[args.held], { age: 0 });
      } else {
        assert.equal(args.want.block, 'dirt');
        assert.ok([air, 'water'].includes(this.at(at).block));
        this.inventory.dirt--;
        this.set(at, 'dirt');
      }
      return ok({ confirmed: true });
    }
    if (id === 'mc.say') return ok();
    assert.fail(`Unexpected fixture operation ${id}`);
  };
}

function play(t, world) {
  const runner = new ScriptRunner({ overrideDir: null, wallMs: ciScale(20_000) });
  t.after(() => runner.close());
  return async (playbook, params, expected = 'ok') => {
    const outcome = await runner.run({ playbook, params: validatePlaybookParams(playbook, params) }, world.dispatch);
    assert.equal(outcome.state, 'ok', JSON.stringify(outcome));
    assert.equal(outcome.returned.status, expected, JSON.stringify(outcome.returned));
    if (expected === 'ok') assert.equal(outcome.effects, 'confirmed');
    return outcome.returned;
  };
}

test('isolated recovery credits self pickup plus inventory, never disappearance or incidental gain', async (t) => {
  const deathPos = p(24.5, 64, -7.5), live = { id: 41, spawnSeq: 2, item: 'iron_ingot', count: 3, pos: p(26.5, 64, -7.5) };
  const vanish = { status: 'partial', dispatch: 'sent', effects: 'partial', reason: 'target_gone' };
  const cases = [
    { receipt: ok({ collected: true, obtained: 3 }), delta: 3, reason: null, confirmed: 3, recovered: 1 },
    { receipt: vanish, delta: 0, reason: 'drop_vanished', vanished: 1 },
    { receipt: { ...vanish, reason: 'collected_by_other', collectedByOther: true }, delta: 3, reason: 'collected_by_other', foreign: 1 },
    { receipt: ok({ collected: true, obtained: 3 }), delta: 0, reason: 'pickup_unverified', effects: 'unknown' },
    { receipt: { ...vanish, reason: 'paused_by_reflex', dispatch: 'inDoubt' }, delta: 0, reason: 'unconfirmed_effect', effects: 'unknown' },
  ];
  const scenario = (one) => {
    let inventory = { iron_ingot: 1 }, entity = live, moved = 0;
    return {
      moves: () => moved,
      dispatch: async (id, args) => {
        validateCapabilityArgs(id, args);
        if (id === 'mc.observe' && args.what === 'state') return { epoch: 11, dimension: 'overworld', pos: deathPos, inventory: { ...inventory } };
        if (id === 'mc.find' && args.kind === 'drops') { assert.deepEqual(args.origin, deathPos); return entity ? [entity] : []; }
        if (id === 'mc.move') {
          assert.equal(args.entityId, live.id);
          assert.equal(args.maxBreak, 0);
          assert.equal(args.maxPlace, 0);
          moved++; entity = null; inventory.iron_ingot += one.delta;
          return one.receipt;
        }
        assert.fail(`unexpected recovery action: ${id}`);
      },
    };
  };
  for (const one of cases) {
    const world = scenario(one), run = play(t, world);
    const survey = await run('survey', { kind: 'drops', deathPos });
    assert.equal(survey.dropStatus, 'observed');
    assert.equal(survey.candidates[0].spawnSeq, 2);
    const result = await run('gather', { recoverDrops: true, deathPos, item: 'iron_ingot', count: 3 }, one.reason ? 'escalate' : 'ok');
    assert.equal(result.reason ?? null, one.reason);
    assert.equal(result.confirmed, one.confirmed ?? 0);
    assert.deepEqual(result.confirmedByItem, one.confirmed ? { iron_ingot: 3 } : {});
    assert.deepEqual(result.drops, { recovered: one.recovered ?? 0, vanished: one.vanished ?? 0, foreign: one.foreign ?? 0 });
    if (one.effects) assert.equal(result.effects, one.effects);
    assert.equal(world.moves(), 1);
  }
  const world = scenario({ receipt: ok(), delta: 0 }), runner = new ScriptRunner({ overrideDir: null });
  t.after(() => runner.close());
  const limited = await runner.run({ playbook: 'gather', maxWriteCalls: 1, params: { recoverDrops: true, item: 'iron_ingot', count: 3, anchor: deathPos } }, world.dispatch);
  assert.equal(limited.returned.reason, 'budget_slice');
  assert.equal(limited.returned.confirmed, 0);
  assert.equal(world.moves(), 0);
});

test('9×9 wheat farm: survey → level uneven ground → water → till and plant 80 cells', async (t) => {
  const world = new FarmWorld();
  const hump = p(1, 64, 1), hole = p(-1, 63, -1), spring = p(8, 63, 0);
  world.set(hump, 'dirt');
  world.set(hole, 'water', { level: 1 });
  world.set(spring, 'water', { level: 0 });
  const run = play(t, world);
  const { site } = await run('survey', { kind: 'site', footprint: '9x9', radius: 1 });
  assert.deepEqual(site.anchor, p(-4, 63, -4));
  assert.deepEqual(site.clear, [hump]);
  assert.deepEqual(site.fill, [hole]);
  assert.equal(site.waterDistance, 8);
  assert.equal(site.flatness, 0.975);

  const pad = await run('place', { mode: 'level', box: site.box, targetY: site.targetY });
  assert.deepEqual([pad.cleared, pad.filled], [1, 1]);
  const water = await run('place', { mode: 'fluid', fluid: 'water', pos: site.waterCenter, excavate: true });
  assert.deepEqual(water.waterPos, site.waterCenter);
  assert.equal(water.poured, 1);
  assert.equal(world.count('water_bucket'), 1);
  assert.equal(world.count('bucket'), 1);

  const args = { area: site.area, waterCenter: water.waterPos, crop: 'wheat' };
  const prepared = await run('tend', { ...args, action: 'prepare' });
  assert.deepEqual([prepared.prepared, prepared.irrigated, prepared.hydrated], [80, 80, 0]);
  const planted = await run('tend', { ...args, action: 'plant' });
  assert.equal(planted.planted, 80);
  assert.ok(world.calls.filter(([id]) => ['mc.equip', 'mc.use', 'mc.dig', 'mc.move'].includes(id)).length < 200);
  assert.equal(world.count('wheat_seeds'), 0);
  for (let z = -4; z <= 4; z++) for (let x = -4; x <= 4; x++) {
    assert.equal(world.at(p(x, 63, z)).block, x || z ? 'farmland' : 'water');
    assert.equal(world.at(p(x, 64, z)).block, x || z ? 'wheat' : air);
  }
  const repeat = await run('tend', { ...args, action: 'plant' });
  assert.equal(repeat.planted, 0);
  assert.equal(repeat.reason, 'already_satisfied');
});

test('2×2 source regeneration, scoop and pour verify blocks and buckets separately', async (t) => {
  const world = new FarmWorld();
  const nw = p(2, 63, 2);
  world.pool = [nw, p(3, 63, 2), p(2, 63, 3), p(3, 63, 3)];
  const run = play(t, world);
  const pool = await run('place', { mode: 'fluid', action: 'infinite_water', origin: nw, excavate: true });
  assert.equal(pool.poured, 2);
  assert.equal(pool.confirmed, 4);
  assert.deepEqual(pool.sourceCells, world.pool);
  assert.equal(world.count('bucket'), 2);
  const scooped = await run('place', { mode: 'fluid', action: 'scoop', pos: nw });
  assert.equal(scooped.scooped, 1);
  assert.equal(world.at(nw).block, air);
  assert.equal(world.count('water_bucket'), 1);
  const poured = await run('place', { mode: 'fluid', pos: p(5, 63, 5), excavate: true });
  assert.deepEqual(poured.waterPos, p(5, 63, 5));
  assert.equal(world.at(p(5, 63, 5)).properties.level, 0);
  assert.equal(world.count('water_bucket'), 0);
  const notSource = await run('place', { mode: 'fluid', action: 'scoop', pos: nw }, 'escalate');
  assert.equal(notSource.reason, 'not_fluid_source');
});

test('bounded crop maintenance uses crop-specific soil, leaves stems and cane bases, and skips immature crops', async (t) => {
  const world = new FarmWorld();
  Object.assign(world.inventory, { carrot: 2, potato: 2, beetroot_seeds: 2, pumpkin_seeds: 2, melon_seeds: 2, sugar_cane: 1, nether_wart: 1 });
  world.set(p(0, 63, 0), 'water', { level: 0 });
  const run = play(t, world);
  for (const [crop, plantedBlock, z] of [['carrots', 'carrots', -1], ['potatoes', 'potatoes', -2], ['beetroots', 'beetroots', -3], ['pumpkin', 'pumpkin_stem', 1], ['melon', 'melon_stem', 2]]) {
    const stem = plantedBlock.endsWith('_stem');
    const area = { min: p(1, 63, z), max: p(stem ? 4 : 2, 63, z) };
    if (crop === 'carrots') {
      const partial = await run('tend', { action: 'prepare', area, crop, limit: 1 }, 'checkpoint');
      assert.deepEqual([partial.prepared, partial.remaining], [1, 1]);
      const continued = await run('tend', { action: 'prepare', area, crop, limit: 1 });
      assert.deepEqual([continued.prepared, continued.remaining], [1, 0]);
    }
    const plot = await run('tend', { action: 'maintain', area, crop });
    assert.deepEqual([plot.prepared, plot.planted], [crop === 'carrots' ? 0 : 2, 2]);
    assert.equal(world.at(p(1, 64, z)).block, plantedBlock);
    if (stem) {
      world.set(p(1, 64, z), `attached_${plantedBlock}`);
      world.set(p(2, 64, z), crop);
      const harvested = await run('tend', { action: 'harvest', area, crop });
      assert.equal(harvested.harvested, 1);
      assert.equal(world.at(p(1, 64, z)).block, `attached_${plantedBlock}`);
      assert.equal(world.at(p(2, 64, z)).block, air);
    } else {
      assert.equal((await run('tend', { action: 'harvest', area, crop })).harvested, 0);
    }
  }
  const cane = p(1, 63, 0), caneArea = { min: cane, max: cane };
  assert.equal((await run('tend', { action: 'plant', area: caneArea, crop: 'sugar_cane' })).planted, 1);
  world.set(p(1, 65, 0), 'sugar_cane');
  world.set(p(1, 66, 0), 'sugar_cane');
  assert.equal((await run('tend', { action: 'harvest', area: caneArea, crop: 'sugar_cane' })).harvested, 2);
  assert.equal(world.at(p(1, 64, 0)).block, 'sugar_cane');
  const soul = p(1, 63, -4);
  world.set(soul, 'soul_sand');
  assert.equal((await run('tend', { action: 'plant', area: { min: soul, max: soul }, crop: 'nether_wart' })).planted, 1);
});

test('bucket receipts require both source and inventory witnesses', async (t) => {
  const world = new FarmWorld(), target = p(2, 63, 0);
  world.set(target, air);
  const dispatch = world.dispatch;
  world.dispatch = (id, args) => {
    if (id !== 'mc.use') return dispatch(id, args);
    world.set(target, 'water', { level: 0 });
    return ok({ confirmed: true });
  };
  const result = await play(t, world)('place', { mode: 'fluid', pos: target }, 'escalate');
  assert.equal(result.effects, 'unknown');
  assert.equal(result.confirmed, 0);
  assert.equal(result.poured, 0);
});

test('protocol 763: bucket transfer uses real block and slot packets; farm mutations use verified hoe and seed uses', { timeout: ciScale(35_000) }, async (t) => {
  const world = new BucketWireWorld({ inventory: { bucket: 1, stone_hoe: 1, wheat_seeds: 3 } });
  world.setSlot(11, 'wheat_seeds', 2);
  world.setSlot(12, 'wheat_seeds', 1);
  const source = p(2, 63, 0), target = p(1, 63, 1);
  world.setBlock(source, 'water', data.blocksByName.water.minStateId, false);
  world.setBlock(target, 'air', undefined, false);
  world.setBlock(p(1, 62, 1), 'dirt', undefined, false);
  const stack = await protocolStack(world);
  t.after(() => stack.close());
  await withFailureTimeline(t, stack, async () => {
    assert.equal((await stack.core.call('connect', { profile: 'local' })).state, 'ready');
    let seq = 0;
    const run = async (playbook, params) => {
      const start = await stack.core.call('run_script', { playbook, params: { ...params, silent: true }, request_id: `survival-${++seq}` });
      const result = start.state === 'running' ? await stack.core.jobs.get(start.job_id).done : start;
      assert.equal(result.state, 'ok', JSON.stringify(result));
      assert.equal(result.effects, 'confirmed', JSON.stringify(result));
      return result.returned;
    };
    const scoop = await run('place', { mode: 'fluid', action: 'scoop', pos: source });
    assert.equal(scoop.scooped, 1);
    assert.equal(world.block(source), 'air');
    assert.equal(world.count('water_bucket'), 1);
    const area = { min: p(0, 63, 0), max: p(1, 63, 1) };
    const start = await stack.core.call('run_script', {
      request_id: 'irrigate-and-plant',
      pipeline: {
        op: 'start', silent: true, steps: [
          { id: 'water', playbook: 'place', params: { mode: 'fluid', pos: target }, expect: { block: 'water', pos: target, props: { level: 0 } } },
          { id: 'plot', playbook: 'tend', params: { area, waterCenter: { $ref: 'water.anchor' }, crop: 'wheat', action: 'maintain' } },
        ],
      },
    });
    const pipeline = start.state === 'running' ? await stack.core.jobs.get(start.job_id).done : start;
    assert.equal(pipeline.plan_state, 'completed', JSON.stringify(pipeline));
    assert.equal(pipeline.effects, 'confirmed');
    const { confirmed_outputs } = await stack.core.call('status', { plan_id: pipeline.plan_id });
    assert.deepEqual(confirmed_outputs.water.anchor, target);
    assert.equal(world.block(target), 'water');
    assert.equal(world.count('bucket'), 1);
    const plot = pipeline.returned;
    assert.deepEqual([plot.prepared, plot.planted], [3, 3]);
    for (const cell of [p(0, 64, 0), p(0, 64, 1), p(1, 64, 0)]) assert.equal(world.block(cell), 'wheat');
    assert.equal(world.count('wheat_seeds'), 0);
    assert.deepEqual(world.errors, []);
  });
});

// --- 12670 new 763 closed-loop tests: tool durability break, furnace smelting, full-inventory anti-re-pickup ---

test('protocol 763 (12670): tool durability exhaustion breaks worn pickaxe and syncs slot removal cleanly', { timeout: ciScale(20_000) }, async (t) => {
  const maxDur = data.itemsByName.wooden_pickaxe.maxDurability;
  const world = new ProtocolWorld({
    simulateDurability: true,
    inventory: { wooden_pickaxe: { name: 'wooden_pickaxe', count: 1, damage: maxDur - 1 } },
  });
  const ore1 = p(1, 64, 0);
  world.setBlock(ore1, 'coal_ore', undefined, false);
  const stack = await protocolStack(world);
  t.after(() => stack.close());
  await withFailureTimeline(t, stack, async () => {
    assert.equal((await stack.core.call('connect', { profile: 'local' })).state, 'ready');
    const res = await stack.core.call('run_script', {
      request_id: 'durability-break',
      code: `
        await mc.equip({ item: 'wooden_pickaxe' });
        const d = await mc.dig({ pos: { x: 1, y: 64, z: 0 }, collect: true });
        const snap = await mc.observe({ what: 'state' });
        return { d, pickaxes: snap.inventory.wooden_pickaxe ?? 0, coal: snap.inventory.coal ?? 0 };
      `,
    });
    const done = res.state === 'running' ? await stack.core.jobs.get(res.job_id).done : res;
    assert.equal(done.state, 'ok', JSON.stringify(done));
    assert.equal(done.returned?.d?.broken, true);
    assert.equal(world.toolsBroken, 1, 'server broke exhausted pickaxe');
    assert.equal(world.count('wooden_pickaxe'), 0);
    assert.equal(done.returned?.pickaxes, 0, 'client synced broken pickaxe removal');
    assert.equal(done.returned?.coal, 1);
  });
});

test('protocol 763 (12670): furnace smelting closed-loop via promoted base ProtocolWorld furnace support', { timeout: ciScale(25_000) }, async (t) => {
  const world = new ProtocolWorld({ inventory: { raw_iron: 2, coal: 1 } });
  const furnacePos = p(2, 64, 0);
  world.setBlock(furnacePos, 'furnace', undefined, false);
  const stack = await protocolStack(world);
  t.after(() => stack.close());
  await withFailureTimeline(t, stack, async () => {
    assert.equal((await stack.core.call('connect', { profile: 'local' })).state, 'ready');
    const res = await stack.core.call('run_script', {
      request_id: 'smelt-763',
      playbook: 'produce',
      params: { method: 'smelt', item: 'iron_ingot', count: 2, pollMs: 150, maxPolls: 25, autoPlaceFurnace: false, silent: true },
    });
    const done = res.state === 'running' ? await stack.core.jobs.get(res.job_id).done : res;
    assert.equal(done.state, 'ok', JSON.stringify(done));
    assert.equal(done.returned?.status, 'ok', JSON.stringify(done));
    assert.equal(world.smelted, 2);
    assert.equal(world.count('iron_ingot'), 2);
    assert.equal(world.count('raw_iron'), 0);
  });
});

test('protocol 763 (12670): full-inventory drop steps away without re-pickup collision and rejects overflow pickup', { timeout: ciScale(20_000) }, async (t) => {
  const world = new ProtocolWorld();
  // Fill all 36 main slots (9..44): 35 full stacks of cobblestone + 1 stack of dirt to discard
  for (let s = 9; s <= 43; s++) world.slots[s] = { name: 'cobblestone', count: 64 };
  world.slots[44] = { name: 'dirt', count: 16 };
  const stack = await protocolStack(world);
  t.after(() => stack.close());
  await withFailureTimeline(t, stack, async () => {
    assert.equal((await stack.core.call('connect', { profile: 'local' })).state, 'ready');

    // Dropping an extra item at the bot's feet while full must block pickup on the server
    const blockedDrop = world.drop(p(0.5, 64.2, 0.5), 'coal', 1, 0);
    world.advance(2);
    assert.ok(world.pickupBlockedFull >= 1, 'full inventory must refuse picking up extra item');
    assert.ok(world.entities.has(blockedDrop.id), 'refused item stays on ground');
    world.removeEntity(blockedDrop);

    // Discarding dirt via mc.drop({ item: 'dirt', count: 16, stepAway: true }) frees a slot without sucking dirt back in
    const res = await stack.core.call('run_script', {
      request_id: 'full-bag-drop',
      code: `
        const dropRes = await mc.drop({ item: 'dirt', count: 16, stepAway: true });
        await mc.wait({ durationMs: 200 });
        const snap = await mc.observe({ what: 'state' });
        return { dropRes, dirt: snap.inventory.dirt ?? 0, emptySlots: snap.emptySlots };
      `,
    });
    const done = res.state === 'running' ? await stack.core.jobs.get(res.job_id).done : res;
    assert.equal(done.state, 'ok', JSON.stringify(done));
    assert.equal(done.returned?.dropRes?.status, 'ok', JSON.stringify(done));
    assert.equal(done.returned?.dirt, 0, 'discarded dirt must not be sucked back into inventory');
    assert.ok(done.returned?.emptySlots >= 1, 'discarding freed at least 1 inventory slot');
  });
});

test('protocol 763 (wave 3A): default produce emits zero template chat and auto-reclaims wilderness crafting_table and empty furnace', { timeout: ciScale(35_000) }, async (t) => {
  const world = new ProtocolWorld({
    inventory: {
      oak_planks: 6,
      cobblestone: 16,
      crafting_table: 1,
      furnace: 1,
      raw_iron: 2,
      coal: 1,
      iron_pickaxe: 1,
    },
  });
  const stack = await protocolStack(world);
  t.after(() => stack.close());
  await withFailureTimeline(t, stack, async () => {
    assert.equal((await stack.core.call('connect', { profile: 'local' })).state, 'ready');

    // 1. Default params (NO silent: true) craft -> places crafting_table, crafts 2 stone_hoe, reclaims crafting_table back to bag
    const craftStart = await stack.core.call('run_script', {
      request_id: 'w3a-default-craft',
      playbook: 'produce',
      params: { item: 'stone_hoe', count: 2 },
    });
    const craftDone = craftStart.state === 'running' ? await stack.core.jobs.get(craftStart.job_id).done : craftStart;
    assert.equal(craftDone.state, 'ok', JSON.stringify(craftDone));
    assert.equal(craftDone.returned?.status, 'ok', JSON.stringify(craftDone));
    assert.equal(world.count('stone_hoe'), 2);
    const tablePos = craftDone.returned?.stationPos;
    assert.ok(tablePos, 'stationPos must record where the temporary crafting_table was placed');
    assert.equal(world.block(tablePos), 'air', 'reclaimed crafting_table cell must be restored to air');
    assert.equal(world.count('crafting_table'), 1, 'reclaimed crafting_table must be back in inventory');

    // 2. Default params (NO silent: true) smelt -> places furnace, smelts 2 iron_ingot, reclaims empty furnace with pickaxe
    const smeltStart = await stack.core.call('run_script', {
      request_id: 'w3a-default-smelt',
      playbook: 'produce',
      params: { method: 'smelt', item: 'iron_ingot', count: 2, pollMs: 150, maxPolls: 25, autoPlaceFurnace: true },
    });
    const smeltDone = smeltStart.state === 'running' ? await stack.core.jobs.get(smeltStart.job_id).done : smeltStart;
    assert.equal(smeltDone.state, 'ok', JSON.stringify(smeltDone));
    assert.equal(smeltDone.returned?.status, 'ok', JSON.stringify(smeltDone));
    assert.equal(world.count('iron_ingot'), 2);
    const furnacePos = smeltDone.returned?.stationPos;
    assert.ok(furnacePos, 'stationPos must record where the temporary furnace was placed');
    assert.equal(world.block(furnacePos), 'air', 'reclaimed empty furnace cell must be restored to air');
    assert.equal(world.count('furnace'), 1, 'reclaimed furnace must be back in inventory');

    // Zero template chat packets & zero playbook_narrations even without silent: true
    assert.equal(world.trace.filter((e) => e.name === 'chat_message').length, 0);
    assert.equal(stack.core.metricsSnapshot().smoothness.companion_chat.playbook_narrations, 0);
  });
});

test('wave 3A: real DaemonCore + ScriptRunner + MissionSupervisor queue drains past soft-blocked playbook job without pausing', { timeout: ciScale(20_000) }, async (t) => {
  const body = new FakeBodyAdapter({ position: p(0.5, 64, 0.5), inventory: { oak_log: 2, iron_pickaxe: 1 } });
  const runner = new ScriptRunner({ overrideDir: null });
  const core = new DaemonCore({ body, runner, ownerAck: false, ambientChat: false, syncWaitMs: 5 });
  t.after(() => core.close());
  await withFailureTimeline(t, { core }, async () => {
    assert.equal((await core.call('connect', { profile: 'local' })).state, 'ready');
    const afterSeq = core.events.seq;

    // Job 1: gather diamond_ore when none exists -> soft blocker (no_targets_found), MUST NOT pause queue
    const sub1 = await core.call('run_script', {
      request_id: 'queue-soft-1',
      playbook: 'gather',
      params: { item: 'diamond', blocks: ['diamond_ore'], count: 1, radius: 8 },
      sync_wait_ms: 0,
    });
    assert.equal(sub1.state, 'running', JSON.stringify(sub1));

    // Job 2: independent craft oak_planks queued behind Job 1 -> must auto-drain and succeed
    const sub2 = await core.call('run_script', {
      request_id: 'queue-soft-2',
      playbook: 'produce',
      params: { item: 'oak_planks', count: 4, useTable: false },
      sync_wait_ms: 0,
    });
    assert.equal(sub2.state, 'queued', JSON.stringify(sub2));

    await until(
      () => {
        const evs = core.events.rows.map((r) => r.event).filter((e) => e.seq > afterSeq);
        return evs.some((e) => e.type === 'job_finished' && e.job_id === sub1.job_id) &&
          evs.some((e) => e.type === 'job_finished' && e.job_id === sub2.job_id);
      },
      'both queued playbook jobs reach terminal job_finished',
      12_000,
    );
    const evs = core.events.rows.map((r) => r.event).filter((e) => e.seq > afterSeq);
    const fin1 = evs.find((e) => e.type === 'job_finished' && e.job_id === sub1.job_id);
    const fin2 = evs.find((e) => e.type === 'job_finished' && e.job_id === sub2.job_id);
    assert.equal(evs.some((e) => e.type === 'queue_paused'), false, `soft blocker must not emit queue_paused: ${JSON.stringify(evs)}`);
    assert.equal(fin1?.returned?.reason ?? fin1?.returned?.escalation?.reason, 'no_targets_found', JSON.stringify(fin1));
    assert.equal(fin2?.state, 'ok', JSON.stringify(fin2));
    assert.equal(body.count('oak_planks'), 4);
    const st = await core.call('status');
    assert.equal(st.queue_paused, false);
    assert.equal(core.metricsSnapshot().smoothness.queue.paused, 0);
  });
});

test('blueprint tool + place({ blueprintId }) builds 5-layer windowed house with auto-scaffolds and cleans up scaffolds in 763 world', { timeout: ciScale(45_000) }, async (t) => {
  const world = new ProtocolWorld({
    inventory: {
      cobblestone: 32,
      oak_planks: 64,
      glass_pane: 8,
      oak_door: 2,
      torch: 4,
      dirt: 32,
      iron_pickaxe: 1,
      iron_shovel: 1,
    },
  });
  const stack = await protocolStack(world);
  t.after(() => stack.close());
  await withFailureTimeline(t, stack, async () => {
    assert.equal((await stack.core.call('connect', { profile: 'local' })).state, 'ready');

    // 1. Create a 5-layer (y=64..68) windowed mini-house via compact palette+layers blueprint
    const created = await stack.core.call('blueprint', {
      action: 'create',
      id: 'live_house',
      origin: { x: 4, y: 64, z: 4 },
      scaffoldBlock: 'dirt',
      palette: {
        C: 'cobblestone',
        W: 'oak_planks',
        G: 'glass_pane',
        D: { block: 'oak_door', props: { facing: 'north' } },
        T: 'torch',
      },
      layers: [
        ['CCC', 'CCC', 'CCC'],
        ['WWW', 'WTW', 'WDW'],
        ['WGW', 'W.W', 'W.W'],
        ['WWW', 'W.W', 'WWW'],
        ['WWW', 'WWW', 'WWW'],
      ],
    });
    assert.equal(created.id, 'live_house');
    assert.equal(created.blueprint.totalBlocks, 42);
    assert.deepEqual(created.blueprint.missingMaterials, {});
    assert.ok(created.scaffoldCellsPlanned > 0, '5-layer house should plan stepped exterior scaffolds');

    // 2. Build via tiny 80-byte place({ blueprintId }) call -> builds low layers, places dirt scaffolds, builds roof, digs back all scaffolds
    const start = await stack.core.call('run_script', {
      request_id: 'bp-763-build',
      playbook: 'place',
      params: { blueprintId: 'live_house', scaffold: true, scaffoldBlock: 'dirt' },
    });
    const done = start.state === 'running' ? await stack.core.jobs.get(start.job_id).done : start;
    assert.equal(done.state, 'ok', JSON.stringify(done));
    assert.equal(done.returned?.status, 'ok', JSON.stringify(done));
    assert.equal(done.returned?.blueprintId, 'live_house');
    assert.equal(done.returned?.blueprintRemaining, 0, JSON.stringify(done.returned));
    assert.equal(done.returned?.scaffoldsRemaining, 0, JSON.stringify(done.returned));

    // 3. Verify key blocks in real 763 world (foundation, door, window, torch, y=68 roof)
    assert.equal(world.block(p(4, 64, 4)), 'cobblestone');
    assert.equal(world.block(p(5, 65, 6)), 'oak_door');
    assert.equal(world.block(p(5, 66, 6)), 'oak_door');
    assert.equal(world.block(p(5, 66, 4)), 'glass_pane');
    assert.ok(['torch', 'wall_torch'].includes(world.block(p(5, 65, 5))));
    assert.equal(world.block(p(5, 68, 5)), 'oak_planks');

    // 4. Verify zero temporary scaffolds left behind around the perimeter and inspect reports done
    const inspected = await stack.core.call('blueprint', { action: 'inspect', id: 'live_house' });
    assert.equal(inspected.doneBlocks, 42);
    assert.equal(inspected.remainingBlocks, 0);
    assert.equal(inspected.activeScaffoldsCount, 0);
    assert.equal(inspected.nextPhase, 'done');
    for (let x = 3; x <= 7; x++) {
      assert.equal(world.block(p(x, 64, 3)), 'air', `north scaffold at (${x},64,3) must be cleared`);
      assert.equal(world.block(p(x, 64, 7)), 'air', `south scaffold at (${x},64,7) must be cleared`);
    }
    assert.equal(world.trace.filter((e) => e.name === 'chat_message').length, 0);
  });
});
