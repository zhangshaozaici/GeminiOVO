import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setImmediate as turn } from 'node:timers/promises';
import { AUTONOMY_TIERS as T } from '../../../dist/body/autonomy-stack.js';
import { point as p, until } from './protocol-763-server.js';

export function shallowPool(world, x = 4, z = 4) {
  for (let dx = 0; dx <= 4; dx++) for (let dz = 0; dz <= 4; dz++) {
    world.setBlock(p(x + dx, 63, z + dz), 'air');
    world.setBlock(p(x + dx, 62, z + dz), 'water');
    world.setBlock(p(x + dx, 61, z + dz), dx === 0 ? 'stone' : 'water');
    world.setBlock(p(x + dx, 60, z + dz), 'stone');
  }
  return { wade: p(x + 1.5, 62, z + 2.5), bed: p(x + 0.5, 62, z + 2.5), submerged: p(x + 3.5, 61, z + 2.5), drowned: p(x + 3.7, 60, z + 2.5) };
}

export async function replayPosition(stack, at) {
  const { world, driver } = stack;
  const id = world.teleport(at);
  await until(() => world.lastTeleportConfirmed === id && driver.bot.entity?.position.x === at.x, 'client confirmed replay position');
}

export async function replayHealth(stack, hp) {
  const received = once(stack.driver.bot._client, 'update_health');
  stack.world.setHealth(hp);
  assert.equal((await received)[0].health, hp);
  await turn();
}

export async function replayAir(stack, air, entity = stack.world.selfId) {
  const received = once(stack.driver.bot._client, 'entity_metadata');
  stack.world.setAir(air, entity);
  const [meta] = await received;
  assert.equal(meta.entityId, entity);
  assert.equal(meta.metadata[0].value, air);
  await turn();
}

export async function drownAndRespawn(stack, pool, dry = stack.world.spawn) {
  const { core, world } = stack;
  const epoch = core.epoch, life = world.life;
  const lifecycle = [];
  const record = (event) => lifecycle.push(event.type);
  stack.body.on('lifecycle', record);
  try {
    await replayPosition(stack, pool.submerged);
    assert.equal(world.submerged(), true, 'pre-death eyes must be under water');
    const meta = once(stack.driver.bot._client, 'entity_metadata');
    world.setAir(0);
    world.respawnAt = dry;
    world.setHealth(0);
    assert.equal((await meta)[0].metadata[0].value, 0);
    await until(() => world.life === life + 1 && core.epoch >= epoch + 2 && core.state === 'ready', 'same-world respawn ready', 7000);
    assert.deepEqual(lifecycle, ['death', 'respawn']);
    assert.equal(world.air, 300);
    assert.equal(stack.driver.bot.health, 20);
    assert.equal(world.submerged(), false);
    assert.equal(world.trace.filter((e) => e.life === world.life && e.name === 'entity_metadata' && e.entityId === world.selfId).length, 0);
  } finally {
    stack.body.off('lifecycle', record);
  }
}

export function replayClock() {
  const real = Date.now;
  let offset = 0;
  Date.now = () => real() + offset;
  return { add: (ms) => { offset += ms; }, close: () => { Date.now = real; } };
}

export async function replayWading(stack, pool, { withDrowned = false, startJob, timedSeconds = 180, clock } = {}) {
  const { core, world, driver } = stack;
  const priorTimer = world.timer != null, priorPhysics = driver.bot.physicsEnabled;
  const time = clock ?? replayClock();
  world.stopTicks();
  driver.bot.physicsEnabled = false;
  const proposals = [], leases = [], outcomes = [];
  const track = (payload) => proposals.push(payload.proposal ?? payload);
  const seq = core.events.seq;
  stack.body.on('reflex', track);
  let combat;
  try {
    const drown = withDrowned ? world.mob('drowned', pool.drowned) : null;
    if (drown) await until(() => driver.bot.entities[drown.id]?.name === 'drowned', 'tracked drowned');
    let starting;
    if (startJob) {
      starting = startJob();
      await until(() => core.arbiter.lease?.tier === T.COGNITIVE_TASK, 'running foreground lease');
      leases.push(['foreground', core.arbiter.lease]);
    }

    const wade = async () => {
      await replayPosition(stack, pool.wade);
      assert.equal(world.block(world.pose), 'water', 'feet must be in the recorded shallow water');
      assert.equal(world.submerged(), false, 'wading tape must stay breathable');
      await replayHealth(stack, 20);
    };
    const finishAtBed = async () => {
      if (!proposals.some((e) => e.hazard === 'drowning')) return;
      await until(() => core._activeReflex?.lease.tier === T.VITAL_ESCAPE || core.events.rows.some(({ event }) =>
        event.seq > seq && event.type === 'reflex' && event.hazard === 'drowning'), 'vital lease or result');
      if (core._activeReflex?.lease.tier === T.VITAL_ESCAPE) {
        const settled = core._activeReflex.settled;
        await replayPosition(stack, pool.bed);
        await settled;
      }
    };
    await wade();
    await finishAtBed();
    if (starting) await starting;
    if (startJob && core.active) await core.active.done;

    if (drown) {
      await replayPosition(stack, pool.bed);
      await until(() => !core.arbiter.lease && !core._reflexTransition && !core.arbiter.revoking, 'idle arbiter before tier-30 combat');
      combat = core.runReflex({
        epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration, sampleAt: Date.now(),
        id: 'mc.attack', tier: T.COMBAT_DEFENSE, targetId: drown.id, args: { entityId: drown.id, timeoutMs: 2500, maxHits: 1 },
      }).catch((err) => { outcomes.push(err.code); });
      await until(() => core.arbiter.lease?.tier === T.COMBAT_DEFENSE, 'running tier-30 lease');
      leases.push(['tier30', core.arbiter.lease]);
      time.add(1500);
      await wade();
      await finishAtBed();
    }

    const ticks = timedSeconds * 20;
    const startTick = world.clockTicks;
    await replayPosition(stack, pool.wade);
    for (let t = 0; t < ticks; t += 30) {
      const n = Math.min(30, ticks - t);
      time.add(n * 50);
      world.advance(n);
      await replayHealth(stack, 20);
    }
    assert.equal(world.clockTicks - startTick, ticks);
    assert.equal(world.air, 300);
    assert.equal(world.submerged(), false);
    assert.equal(world.trace.filter((e) => e.life === world.life && e.name === 'entity_metadata' && e.entityId === world.selfId).length, 0);
    await finishAtBed();
    if (combat) await combat;
    const events = core.events.rows.map(({ event }) => event).filter((e) => e.seq > seq);
    return {
      ticks,
      false_drowning_proposals: proposals.filter((e) => e.hazard === 'drowning').length,
      false_drowning_cancellations: leases.filter(([kind, l]) => kind === 'foreground' && l.revokeReason === 'preempted').length,
      false_tier30_preemptions: leases.filter(([kind, l]) => kind === 'tier30' && l.revokeReason === 'preempted').length,
      unarmed_rush_proposals: proposals.filter((e) => e.tier === T.COMBAT_DEFENSE && e.id === 'mc.attack').length,
      false_escape_successes: events.filter((e) => e.type === 'reflex' && e.hazard === 'drowning' && e.outcome === 'ok').length,
      outcomes,
    };
  } finally {
    stack.body.off('reflex', track);
    driver.bot.physicsEnabled = priorPhysics;
    if (!clock) time.close();
    if (priorTimer) world.startTicks();
  }
}
