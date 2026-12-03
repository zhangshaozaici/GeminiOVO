import assert from 'node:assert/strict';
import test from 'node:test';
import { NavigationEngine } from '../../dist/body/navigation/engine.js';
import { ProtocolWorld, protocolStack, point as p, until } from './protocol-763-harness.js';
import { shallowPool, drownAndRespawn, replayAir, replayPosition, replayWading } from './replay-scenarios.js';

async function ready(t,world,opts={}) {
  const stack=await protocolStack(world,{syncWaitMs:25,...opts});
  t.after(()=>stack.close());
  assert.equal((await stack.core.call('connect',{profile:'local'})).state,'ready');
  return stack;
}

test('763 RED: no stale drowning, task cancellations or tier-30 preemptions after dry respawn and 180s shallow wading', { timeout:25_000 }, async t=>{
  const world=new ProtocolWorld({ticking:false});
  const pool=shallowPool(world);
  const stack=await ready(t,world);
  await drownAndRespawn(stack,pool);
  const result=await replayWading(stack,pool,{ withDrowned:true, startJob:()=>stack.core.call('run_script',{
    code:'await mc.wait({durationMs:1400}); return "finished";', request_id:'resume-after-respawn',
  }) });
  const {false_drowning_proposals,false_drowning_cancellations,false_tier30_preemptions}=result;
  assert.deepEqual({false_drowning_proposals,false_drowning_cancellations,false_tier30_preemptions}, {
    false_drowning_proposals:0, false_drowning_cancellations:0, false_tier30_preemptions:0,
  });
});

test('763: foreign air metadata cannot overwrite or pin fresh own air', { timeout:12_000 }, async t=>{
  const world=new ProtocolWorld({ticking:false});
  const stack=await ready(t,world);
  const mob=world.mob('drowned',p(9.5,64,9.5));
  await until(()=>stack.driver.bot.entities[mob.id]?.name==='drowned','foreign entity spawn');
  await replayAir(stack,0,mob.id);
  assert.equal(stack.driver.ownAirSupply(),null,'before the first self packet, foreign air is not evidence');
  const readback=[];
  for (const [entity,air] of [[world.selfId,180],[mob.id,0],[world.selfId,255],[mob.id,45]]) {
    await replayAir(stack,air,entity);
    readback.push([stack.driver.ownAirSupply(),stack.driver.ownOxygenLevel()]);
  }
  assert.deepEqual(readback,[[180,12],[180,12],[255,17],[255,17]]);
});

test('763 RED: prototype-path pickup retains confirmed navigation edits and a pending edit', { timeout:20_000 }, async t=>{
  const world=new ProtocolWorld();
  const stack=await ready(t,world,{syncWaitMs:5000});
  assert.equal(Object.hasOwn(stack.driver,'runNavigation'),false,'exercise production prototype path');
  const observed=[];
  for (const pending of [false,true]) {
    const at=p(pending ? 6.5 : 3.5,64,.5);
    const edit=p(Math.floor(at.x),64,1);
    world.setBlock(edit,'oak_planks');
    const drop=world.drop(at,'wheat_seeds');
    await until(()=>stack.driver.bot.entities[drop.id]?.metadata?.[8],'drop item metadata');
    // Fault seam is the nested navigation result, never driver.runNavigation.
    // The real pickup controller still needs collect + matching set_slot.
    const nav=t.mock.method(NavigationEngine.prototype,'run',async()=>{
      world.setBlock(edit,'air',undefined,!pending);
      await replayPosition(stack,at);
      assert.ok(world.inPickupRange(drop.at));
      world.advance(2);
      return {
        dispatched:true, reached:!pending, partial:pending, effects:pending?'unknown':'confirmed', pos:at,
        reason:pending?'unconfirmed_edit':null, edits:{broken:pending?0:1,placed:0,opened:0},
      };
    });
    try {
      const job=await stack.core.call('run_script',{
        code:'return await mc.move({entityId:'+drop.id+',route:"wilderness",timeoutMs:3500});',request_id:'pickup-'+pending,
      });
      assert.ok(nav.mock.callCount()>0,'nested navigation must be executed');
      assert.equal(world.count('wheat_seeds'), pending?2:1,'server credited pickup');
      if (!pending) assert.equal(job.returned?.obtained,1,JSON.stringify(job));
      observed.push({broken:job.returned.edits?.broken,effects:job.returned.effects});
    } finally { nav.mock.restore(); }
  }
  assert.deepEqual(observed,[{broken:1,effects:'confirmed'},{broken:0,effects:'unknown'}]);
});

test('763 RED: a submerged drowned does not cause a shallow-seabed escape loop or repeated unarmed rush', { timeout:25_000 }, async t=>{
  const world=new ProtocolWorld({ticking:false});
  const pool=shallowPool(world);
  const stack=await ready(t,world);
  await drownAndRespawn(stack,pool);
  assert.equal(world.count('shield'),0);
  assert.equal(world.count('stone_sword'),0);
  const result=await replayWading(stack,pool,{ withDrowned:true });
  const {false_drowning_proposals,false_escape_successes,unarmed_rush_proposals}=result;
  assert.deepEqual({false_drowning_proposals,false_escape_successes,unarmed_rush_proposals}, {
    false_drowning_proposals:0,false_escape_successes:0,unarmed_rush_proposals:0,
  });
});
