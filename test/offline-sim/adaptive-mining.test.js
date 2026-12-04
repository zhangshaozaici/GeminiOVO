import assert from 'node:assert/strict';
import test from 'node:test';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { DaemonCore } from '../../dist/daemon/index.js';
import { ScriptRunner } from '../../dist/runner/index.js';
import { ProtocolWorld, protocolStack } from './protocol-763-harness.js';

const p = (x, y, z) => ({ x, y, z });
const key = ({ x, y, z }) => `${x},${y},${z}`;
const quotas = { raw_iron: 64, raw_gold: 64, diamond: 32 };
const reserve = { raw_iron: 56, raw_gold: 56, diamond: 24 };
const ore = { raw_iron: 'deepslate_iron_ore', raw_gold: 'deepslate_gold_ore', diamond: 'deepslate_diamond_ore' };

// FakeBodyAdapter models player inventory; this fixture adds pinned chest windows
// for the unstackable tools in this mission.
class MiningBody extends FakeBodyAdapter {
  chestId = 0;
  chestAt(at) { return this.containers.get(`${this.profile}:${this.dimension()}:${key(at)}`); }

  async use(args, ctx) {
    const receipt = await super.use(args, ctx);
    if (receipt.status !== 'ok' || !args.want?.window) return receipt;
    const at = args.aim.pos;
    this.openChest = this.chestAt(at);
    assert.ok(this.openChest && this.blockAt(at) === 'chest');
    assert.ok(Math.hypot(this.pos.x-at.x, this.pos.y-at.y, this.pos.z-at.z) < 4.4);
    this.slotLedger.open(++this.chestId);
    return { ...receipt,window:{ id:this.chestId,generation:this.slotLedger.windowGeneration,family:'chest' } };
  }

  inspectWindow() {
    const win = super.inspectWindow();
    if (!this.openChest || win.isPlayerInventory) return win;
    return { ...win, inventoryStart:27, slotCount:63,
      containerSlots:[...this.openChest].map(([slot,item]) => ({ ...item,slot })),
      playerSlots:win.playerSlots.filter(s => s.slot >= 9 && s.slot <= 44).map(s => ({ ...s,windowSlot:s.slot+18 })),
    };
  }

  window(args, ctx) {
    if (!this.openChest || !['quickMove','move'].includes(args.action)) {
      const receipt = super.window(args, ctx);
      if (receipt.closed) {
        this.openChest = null;
        this.slotLedger.inventoryStateStale = false;
      }
      return receipt;
    }
    ctx.guard();
    const { id,windowGeneration,playerSlots,containerSlots } = this.inspectWindow();
    assert.equal(args.windowId, id);
    assert.equal(args.generation, windowGeneration);
    const from = args.slot ?? args.from, depositing = from >= 27;
    const item = depositing ? playerSlots.find(s => s.windowSlot === from) : containerSlots.find(s => s.slot === from);
    assert.equal(item?.count, 1);
    const read = slot => slot < 27 ? this.openChest.get(slot) : this.slotLedger.slots.get(slot - 18);
    const start = depositing ? 0 : 27, end = depositing ? 27 : 63;
    let to = args.to ?? start;
    if (args.to === undefined) while (to < end && read(to)) to++;
    assert.ok(to >= start && to < end && !read(to));
    const source = read(from);
    const before = { ...source,slot:from }, after = { ...source,slot:to };
    const playerSlot = (depositing ? from : to) - 18, chestSlot = depositing ? to : from;
    if (depositing) {
      this.slotLedger.slots.delete(playerSlot);
      this.openChest.set(chestSlot, after);
    } else {
      this.openChest.delete(chestSlot);
      this.slotLedger.slots.set(playerSlot, { ...source,slot:playerSlot });
    }
    this.inventory[item.name] = (this.inventory[item.name] ?? 0) + (depositing ? -1 : 1);
    this.emit('serverInventory', { epoch:this.epoch,seq:++this.invSeq });
    return { status:'ok', dispatch:'sent', effects:'confirmed', action:args.action, count:1,
      changedSlots:[{ slot:from,before,after:null },{ slot:to,before:null,after }] };
  }
}

function miningWorld() {
  const slots = { 9: { name:'dirt',count:48 }, 10: { name:'granite',count:32 }, 11: { name:'oak_planks',count:16 },
    12: { name:'stick',count:8 }, 36: { name:'iron_pickaxe',count:1,damage:241 } };
  Object.entries(reserve).forEach(([name, count], i) => { slots[13 + i] = { name, count }; });
  for (let i = 9; i <= 41; i++) slots[i] ??= { name:'arrow',count:64 };
  const body = new MiningBody({ position:p(.5,-51,.5), inventorySlots:slots, navigationMode:'engine' });
  for (let x = -7; x <= 20; x++) for (let z = -6; z <= 6; z++) for (let y = -55; y <= -47; y++) {
    body.setBlock(p(x,y,z), 'deepslate');
  }
  for (let x = -5; x <= 3; x++) for (const y of [-51,-50]) body.setBlock(p(x,y,0), 'air');
  for (let x = 6; x <= 16; x++) for (let z = -4; z <= 4; z++) for (let y = -54; y <= -49; y++) {
    body.setBlock(p(x,y,z), 'air');
  }
  const supply = p(2,-51,1), chest = p(7,-54,2);
  body.setBlock(supply, 'chest');
  body.setBlock(chest, 'chest');
  body.setBlock(p(8,-54,2), 'crafting_table');
  const veins = {};
  for (const [index, [item, block]] of Object.entries(ore).entries()) {
    veins[item] = Array.from({ length:9 }, (_, i) => p(7 + i, -53, [-5,5,-5][index]));
    if (item === 'diamond') veins[item] = veins[item].map(pos => p(pos.x,-52,pos.z));
    for (const at of veins[item]) body.setBlock(at, block);
  }
  return { body, supply, chest, veins };
}

test('adaptive mining pipeline reaches all three stocks through confirmed work, reflexes and recovery', { timeout:45_000 }, async t => {
  const { body, supply, chest, veins } = miningWorld();
  const runner = new ScriptRunner({ overrideDir:null });
  const core = new DaemonCore({ body, runner, ownerAck:false, ambientChat:false });
  t.after(() => core.close());
  await core.call('connect', { profile:'local' });
  body.setContainer(supply, [{ name:'iron_pickaxe',count:1 }]);
  body.setContainer(chest, []);
  const container = at => [...body.chestAt(at).values()];
  assert.equal(body.tacticalFrame().terrain.mode, 'enclosed');
  assert.equal(body.snapshot().emptySlots, 3);

  const segments = [], start = runner.start.bind(runner);
  t.mock.method(runner, 'start', (...args) => {
    const handle = start(...args);
    segments.push({ book:args[0].playbook, params:args[0].params, done:handle.done });
    return handle;
  });

  const pauses = [], combat = [], discarded = [], dug = [], moves = [];
  const crafts = [], stash = [];
  let windowView;
  const execute = body.execute.bind(body);
  function pauseForCombat(cap, receipt, signal) {
    // Suspend while the RPC still owns the lease, after its packet-backed progress.
    pauses.push(cap);
    const entityId = 1000 + pauses.length;
    body.entities.push({ id:entityId, name:'zombie', type:'mob', pos:{ ...body.pos }, hp:1 });
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => resolve({
        ...receipt, status:'partial', reason:'aborted', dispatch:'sent', effects:'partial',
      }), { once:true });
      void core.runReflex({ id:'mc.attack', args:{ entityId }, targetId:entityId, tier:AUTONOMY_TIERS.COMBAT_DEFENSE,
        epoch:core.epoch, stopGeneration:core.stopLatch.stopGeneration }).then(() => {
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
      dug.push({ pos:args.pos, block:args.expectedBlock });
      if (args.expectedBlock === ore.diamond && body.count('diamond') === 31) return pauseForCombat(cap, receipt, ctx.signal);
    }
    if (cap === 'mc.observe' && args.what === 'window') windowView = receipt;
    if (cap === 'mc.window' && args.action === 'craft') crafts.push({ args, receipt });
    if (cap === 'mc.window' && ['move', 'quickMove'].includes(args.action)) {
      const source = windowView?.playerSlots?.find(slot => slot.windowSlot === (args.slot ?? args.from));
      if (source?.name === 'wooden_pickaxe') stash.push({ source, args, receipt, window:windowView });
    }
    return receipt;
  });

  const result = await core.call('run_script', { request_id:'adaptive-mining', pipeline:{ op:'start', silent:true, steps:[
    { id:'room', playbook:'transfer', params:{ mode:'make_room', minEmptySlots:4, keepItems:['oak_planks'], avoidHeading:{ x:1,z:0 } } },
    { id:'stock', playbook:'gather', params:{ quotas, basis:'stock', workY:-54, route:'wilderness', anchor:p(7.5,-54,.5),
      maxBreakBudget:70, maxPlaceBudget:0, minDurability:10, allowToolCraft:false } },
    { id:'craft', playbook:'produce', params:{ item:'wooden_pickaxe',count:2 } },
    { id:'stash', playbook:'transfer', params:{ mode:'stash', chestPos:chest, item:'wooden_pickaxe',count:2,strictCount:true } },
  ] } });
  assert.equal(result.plan_state, 'completed', JSON.stringify(result));
  assert.notEqual(result.effects, 'unknown');

  const outcomes = await Promise.all(segments.map(segment => segment.done));
  assert.ok(outcomes.every(outcome => outcome.state === 'ok' && outcome.effects !== 'unknown'), JSON.stringify(outcomes));
  assert.ok(outcomes.every(outcome => !JSON.stringify(outcome).includes('unconfirmed_effect')));
  assert.equal(outcomes.filter(outcome => outcome.returned?.reason === 'paused_by_reflex').length, 2);
  assert.deepEqual(pauses, ['mc.move', 'mc.dig']);
  assert.equal(combat.filter(receipt => receipt.killed).length, 2);
  assert.ok(segments.some(({ book, params }) => book === 'sustain' && params.minDurability >= 10 && params.maxCrafts === 0));
  assert.equal(container(supply).length, 0, 'the worn tool was replaced from stock');

  assert.deepEqual(discarded.map(({ receipt }) => receipt.item), ['dirt']);
  for (const { receipt, before } of discarded) {
    assert.equal(before.terrain.mode, 'enclosed');
    assert.equal(before.terrain.headroom, 1);
    assert.ok(body.excludedDropIds.has(receipt.entityId));
    assert.equal(body.count(receipt.item), 0);
  }

  assert.ok(moves.some(({ before,args,receipt }) => before.terrain.mode === 'enclosed' &&
    args.route === 'wilderness' && args.maxPlace === 0 && receipt.pos.y < before.pose.y && receipt.edits.broken > 0));
  assert.ok(moves.some(({ before,args,receipt }) => before.terrain.mode === 'open' &&
    Math.floor(before.pose.y) === -54 && args.work?.op === 'dig' && receipt.coveredIds.length > 0));
  assert.deepEqual(Object.fromEntries(Object.keys(quotas).map(item => [item,body.count(item)])), quotas);
  assert.equal(dug.length, 24);
  assert.equal(new Set(dug.map(({ pos }) => key(pos))).size, 24);
  for (const cells of Object.values(veins)) assert.equal(cells.filter(at => body.blockAt(at) === 'air').length, 8);

  assert.deepEqual(crafts.map(({ args }) => [args.item,args.count,args.useTable]), [['wooden_pickaxe',2,true]]);
  assert.equal(crafts[0].receipt.crafted, 2);
  assert.equal(stash.length, 2);
  for (const { source,args,receipt,window } of stash) {
    assert.notEqual(source.slot, source.windowSlot);
    assert.equal(args.windowId, window.id);
    assert.ok(receipt.changedSlots.some(change => change.slot === source.windowSlot && change.before.name === 'wooden_pickaxe' && !change.after));
    assert.ok(receipt.changedSlots.some(change => change.slot < window.inventoryStart && change.after.name === 'wooden_pickaxe'));
  }
  assert.equal(body.count('wooden_pickaxe'), 0);
  assert.equal(container(chest).filter(slot => slot.name === 'wooden_pickaxe').length, 2);
  const { smoothness, tokens_and_payload:{ script_source } } = core.metricsSnapshot();
  assert.equal(script_source.inline_jobs, 0);
  assert.equal(script_source.pipeline_jobs, 1);
  assert.equal(smoothness.foreground.inline.steps, 0);
  assert.equal(smoothness.foreground.playbook.steps, 4);
  assert.equal(smoothness.foreground.playbook.failed_steps, 0);
});

test('a 763 pillar support lost before the apex is replanned without an unconfirmed placement', { timeout:30_000 }, async t => {
  const world = new ProtocolWorld({ inventory:{ cobblestone:4,oak_log:2 } });
  const support = p(0,63,0), pillar = p(0,64,0);
  world.setBlock(support, 'stone');
  world.setBlock(p(0,62,0), 'stone');
  const stack = await protocolStack(world);
  t.after(() => stack.close());
  const { core } = stack;
  assert.equal((await core.call('connect', { profile:'local' })).state, 'ready');
  const { driver } = stack, prepare = driver.prepareJumpPlacement.bind(driver);
  const placements = () => world.trace.filter(event => event.dir === 'out' && event.name === 'block_place');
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

  const result = await core.call('run_script', { request_id:'pillar-replan', pipeline:{ op:'start',silent:true,steps:[
    { id:'climb',playbook:'travel',params:{ to:p(.5,65,.5),intent:'exact',range:.25,route:'wilderness',
      maxBreak:0,maxPlace:1,allowPillar:true,allowBridge:false,timeoutMs:8000 } },
    { id:'supplies',playbook:'produce',params:{ item:'oak_planks',count:8 } },
  ] } });
  assert.ok(removedAt > 64.1 && removedAt < 65, `support lost at Y=${removedAt}`);
  assert.ok(restoredAt > 64 && restoredAt < 65, `support restored on descent at Y=${restoredAt}`);
  assert.ok(failed, 'the first airborne placement must lose its witness');
  assert.equal(result.plan_state, 'completed', JSON.stringify(result));
  assert.notEqual(result.effects, 'unknown');
  assert.equal(placements().length, 1, 'only the newly verified attempt sends a placement packet');
  assert.equal(world.block(pillar), 'cobblestone');
  assert.equal(world.count('cobblestone'), 3);
  assert.equal(world.count('oak_planks'), 8);
  assert.equal(core.metricsSnapshot().tokens_and_payload.script_source.inline_jobs, 0);
});
