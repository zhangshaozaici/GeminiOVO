import test from 'node:test';
import assert from 'node:assert/strict';
import { validateCapabilityArgs } from '../../dist/contracts/capabilities.js';
import { validatePlaybookParams } from '../../dist/contracts/playbooks.js';
import { ScriptRunner } from '../../dist/runner/index.js';
import { ProtocolWorld, protocolStack, point as p, data } from './protocol-763-harness.js';

const key = (o) => `${o.x},${o.y},${o.z}`;
const air = 'air';
const ok = (fields = {}) => ({ status: 'ok', effects: 'confirmed', ...fields });
const SEED_BLOCKS = { wheat_seeds: 'wheat', carrot: 'carrots', potato: 'potatoes', beetroot_seeds: 'beetroots',
  pumpkin_seeds: 'pumpkin_stem', melon_seeds: 'melon_stem', sugar_cane: 'sugar_cane', nether_wart: 'nether_wart' };

// Independent fixture: separate voxels and inventory; water spreads only after a tick.
class FarmWorld {
  blocks = new Map();
  inventory = { dirt: 64, water_bucket: 2, stone_hoe: 1, wheat_seeds: 80 };
  pos = p(0.5, 64, 0.5);
  calls = [];
  hold = null;

  at(pos) {
    return this.blocks.get(key(pos)) ?? { block: pos.y === 63 ? 'grass_block' : pos.y < 63 ? 'dirt' : air, properties: {} };
  }

  set(pos, block, properties = {}) {
    this.blocks.set(key(pos), { block, properties });
  }

  count(item) { return this.inventory[item] ?? 0; }

  exchange(from, to) {
    assert.ok(this.count(from) > 0);
    this.inventory[from]--;
    this.inventory[to] = this.count(to) + 1;
  }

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
      if (args.awayFrom) {
        this.pos = p(args.awayFrom.x - 1.5, 64, args.awayFrom.z + 0.5);
        return ok({ reached:true, pos:this.pos, edits });
      }
      const { targets } = args.work;
      const stands = [this.pos, ...targets.flatMap(({ x,z }) =>
        [[1,0],[-1,0],[0,1],[0,-1]].map(([dx,dz]) => p(x+dx+.5,64,z+dz+.5)))];
      const covers = (stand,target) => Math.hypot(stand.x-target.x-.5,stand.y+1.62-target.y-.5,stand.z-target.z-.5) < 4.2;
      const standable = ({ x,y,z }) => {
        const at = dy => this.at(p(Math.floor(x),y+dy,Math.floor(z))).block;
        return ![air,'water'].includes(at(-1)) && !['dirt','water','lava'].includes(at(0));
      };
      const best = stands.filter(standable).map(pos => ({ pos,covered:targets.filter(target => covers(pos,target)) }))
        .filter(({ covered }) => covered.includes(targets[0])).sort((a,b) => b.covered.length-a.covered.length)[0];
      assert.ok(best,'the work face has a dry stand in the farm fixture');
      this.pos = best.pos;
      return ok({ reached:true, pos:this.pos, edits, selected:{ id:key(targets[0]) }, coveredIds:best.covered.map(key) });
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
          assert.ok([p(at.x + 1, at.y, at.z), p(at.x - 1, at.y, at.z), p(at.x, at.y, at.z + 1), p(at.x, at.y, at.z - 1)]
            .some((pos) => this.at(pos).block === 'water'));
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
  const runner = new ScriptRunner({ overrideDir: null, wallMs: 20_000 });
  t.after(() => runner.close());
  return async (playbook, params, expected = 'ok') => {
    const outcome = await runner.run({ playbook, params: validatePlaybookParams(playbook, params) }, world.dispatch);
    assert.equal(outcome.state, 'ok', JSON.stringify(outcome));
    assert.equal(outcome.returned.status, expected, JSON.stringify(outcome.returned));
    if (expected === 'ok') assert.equal(outcome.effects, 'confirmed');
    return outcome.returned;
  };
}

test('isolated recovery sees only the new epoch, crediting self pickup plus inventory, never disappearance or incidental gain', async (t) => {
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
    return { moves: () => moved, dispatch: async (id, args) => {
      validateCapabilityArgs(id, args);
      if (id === 'mc.observe' && args.what === 'state') return { epoch: 11, dimension: 'overworld', pos: deathPos, inventory: { ...inventory } };
      if (id === 'mc.find' && args.kind === 'drops') {
        assert.deepEqual(args.origin, deathPos);
        return entity ? [entity] : [];
      }
      if (id === 'mc.move') {
        assert.equal(args.entityId, live.id);
        assert.equal(args.maxBreak, 0);
        assert.equal(args.maxPlace, 0);
        moved++;
        entity = null;
        inventory.iron_ingot += one.delta;
        return one.receipt;
      }
      assert.fail(`unexpected recovery action: ${id}`);
    } };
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
    assert.equal(world.moves(), 1, 'neither missing evidence nor in-doubt writes authorize an unchanged replay');
  }

  const world = scenario({ receipt: ok(), delta: 0 }), runner = new ScriptRunner({ overrideDir: null });
  t.after(() => runner.close());
  const limited = await runner.run({ playbook: 'gather', maxWriteCalls: 1,
    params: { recoverDrops: true, item: 'iron_ingot', count: 3, anchor: deathPos } }, world.dispatch);
  assert.equal(limited.returned.reason, 'budget_slice');
  assert.equal(limited.returned.confirmed, 0);
  assert.equal(world.moves(), 0);
});

test('9×9 wheat farm: survey → level uneven ground → water → till and plant 80 cells in the isolated runner', async (t) => {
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
  const writes = world.calls.filter(([id]) => ['mc.equip', 'mc.use', 'mc.dig', 'mc.move'].includes(id));
  assert.ok(writes.length < 200, `${writes.length} writes`);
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
  for (const [crop, plantedBlock, z] of [['carrots', 'carrots', -1], ['potatoes', 'potatoes', -2], ['beetroots', 'beetroots', -3],
    ['pumpkin', 'pumpkin_stem', 1], ['melon', 'melon_stem', 2]]) {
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
      const immature = await run('tend', { action: 'harvest', area, crop });
      assert.equal(immature.harvested, 0);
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
    return ok({ confirmed: true }); // Deliberately no slot debit/credit.
  };
  const result = await play(t, world)('place', { mode: 'fluid', pos: target }, 'escalate');
  assert.equal(result.effects, 'unknown');
  assert.equal(result.confirmed, 0);
  assert.equal(result.poured, 0);
});

// The wire fixture supplies bucket physics from the client's actual look ray;
// no planned target coordinates are injected into the driver or the server.
class BucketWireWorld extends ProtocolWorld {
  onPacket(name, q) {
    super.onPacket(name, q);
    if (Number.isFinite(q.yaw) && Number.isFinite(q.pitch)) this.look = q;
    if (name !== 'use_item' || !this.look) return;
    this.send('acknowledge_player_digging', { sequenceId: q.sequence });
    const slot = q.hand === 1 ? 45 : 36 + this.hotbar, held = this.slots[slot];
    if (!['bucket', 'water_bucket'].includes(held?.name)) return;
    const { yaw, pitch } = this.look, a = yaw * Math.PI / 180, b = pitch * Math.PI / 180;
    const dir = p(-Math.sin(a) * Math.cos(b), -Math.sin(b), Math.cos(a) * Math.cos(b));
    const e = this.eye();
    let previous;
    for (let d = 0; d <= 4.6; d += 0.025) {
      const at = p(Math.floor(e.x + d * dir.x), Math.floor(e.y + d * dir.y), Math.floor(e.z + d * dir.z));
      const block = this.block(at);
      if (held.name === 'bucket' && block === 'water' && this.stateAt(at) === data.blocksByName.water.minStateId) {
        this.setBlock(at, 'air');
        this.setSlot(slot, 'water_bucket', 1);
        return;
      }
      if (block !== 'air' && block !== 'water') {
        if (held.name === 'water_bucket' && previous && this.block(previous) === 'air') {
          this.setBlock(previous, 'water', data.blocksByName.water.minStateId);
          this.setSlot(slot, 'bucket', 1);
        }
        return;
      }
      previous = at;
    }
  }
}

test('protocol 763: bucket transfer uses real block and slot packets; farm mutations use verified hoe and seed uses', { timeout: 35_000 }, async (t) => {
  const world = new BucketWireWorld({ inventory: { bucket: 1, stone_hoe: 1, wheat_seeds: 3 } });
  world.setSlot(11, 'wheat_seeds', 2);
  world.setSlot(12, 'wheat_seeds', 1);
  const source = p(2, 63, 0), target = p(1, 63, 1);
  world.setBlock(source, 'water', data.blocksByName.water.minStateId, false);
  world.setBlock(target, 'air', undefined, false);
  world.setBlock(p(1, 62, 1), 'dirt', undefined, false);
  const stack = await protocolStack(world);
  t.after(() => stack.close());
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
  const start = await stack.core.call('run_script', { request_id: 'irrigate-and-plant', pipeline: { op: 'start', silent: true, steps: [
    { id: 'water', playbook: 'place', params: { mode: 'fluid', pos: target }, expect: { block: 'water', pos: target, props: { level: 0 } } },
    { id: 'plot', playbook: 'tend', params: { area, waterCenter: { $ref: 'water.anchor' }, crop: 'wheat', action: 'maintain' } },
  ] } });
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
