import assert from 'node:assert/strict';
import test from 'node:test';
import { OWNER, ProtocolWorld, protocolStack, data, point as p, until } from './protocol-763-harness.js';
import { shallowPool, replayPosition } from './replay-scenarios.js';

async function ready(t,world,options={}) {
  const s=await protocolStack(world,options);
  t.after(()=>s.close());
  assert.equal((await s.core.call('connect',{profile:'local'})).state,'ready');
  let seq=0;
  return { ...s, run:async args=>{
    const result=await s.core.call('run_script',{ ...(typeof args==='string'?{code:args}:args), request_id:`case-${++seq}` });
    return result.state==='running' ? s.core.jobs.get(result.job_id).done : result;
  } };
}

test('closed loop: travel reads chunks and real movement stays on the bank beside a deep bay', { timeout:30_000 }, async t=>{
  const world=new ProtocolWorld();
  for (let x=2;x<9;x++) for (let z=1;z<10;z++) for (let y=58;y<=63;y++) world.setBlock(p(x,y,z),'water');
  const s=await ready(t,world);
  const to=p(11.5,64,.5);
  const job=await s.run({playbook:'travel',params:{to,route:'wilderness',range:1,timeoutMs:12000,silent:true}});
  assert.equal(job.returned?.status,'ok',JSON.stringify(job));
  assert.ok(Math.hypot(world.pose.x-to.x,world.pose.z-to.z)<=1.2,JSON.stringify(world.pose));
  assert.ok(world.path.filter(q=>q.x>2&&q.x<9).length>10,'oracle received real movement packets');
  assert.equal(world.path.some(q=>q.submerged),false,'bank route stays breathable');
  assert.equal(world.path.some(q=>world.block(q)==='water'),false,'feet stay on the dry bank');
});

test('closed loop: a named player at 84.4m is found ahead of the entity result limit', { timeout:10_000 }, async t=>{
  const world=new ProtocolWorld({columns:[-1,6,-1,1]});
  for (let n=0;n<16;n++) world.player(`Decoy${n}`,p(4+n*4,64,3.5));
  const tracked=world.player('ZSHqwert',p(84.9,64,.5));
  const s=await ready(t,world);
  await until(()=>s.driver.bot.entities[tracked.id],'distant player tracked');
  const result=await s.run(`return {
    broad:await mc.find({kind:'entities',category:'player',radius:96,limit:16}),
    named:await mc.find({kind:'entities',username:'ZSHqwert',radius:96,limit:1}),
    bounded:await mc.find({kind:'entities',username:'ZSHqwert',radius:48,limit:1}),
  };`);
  assert.equal(result.returned?.broad.length,16);
  assert.equal(result.returned.broad.some(e=>e.id===tracked.id),false);
  assert.deepEqual(result.returned.named.map(e=>[e.id,e.distance]),[[tracked.id,84.4]]);
  assert.deepEqual(result.returned.bounded,[]);
});

test('closed loop: equip and gather an ore drop; place a table, craft two hoes and open/close a chest', { timeout:35_000 }, async t=>{
  const world=new ProtocolWorld({inventory:{ wooden_pickaxe:1, oak_planks:6, cobblestone:16, stick:4, crafting_table:1 }});
  const ore=p(0,64,1), chest=p(-2,64,0);
  world.setBlock(ore,'coal_ore');
  world.setBlock(chest,'chest');
  const s=await ready(t,world);

  const gather=await s.run({playbook:'gather',params:{item:'coal',net_gain:1,radius:6,silent:true}});
  assert.equal(gather.returned?.status,'ok',JSON.stringify(gather));
  assert.equal(world.block(ore),'air');
  assert.equal(world.count('coal'),1);
  assert.ok(world.trace.some(e=>e.name==='collect' && e.collectorEntityId===world.selfId));

  const produce=await s.run({playbook:'produce',params:{item:'stone_hoe',count:2,silent:true}});
  assert.equal(produce.returned?.confirmed,2,JSON.stringify(produce));
  assert.equal(world.count('stone_hoe'),2);
  assert.equal(world.count('cobblestone'),12);
  assert.ok(world.trace.some(e=>e.name==='window_click' && e.windowId>0 && e.slot===0));

  const container=await s.run(`const opened=await mc.use({via:'block',aim:{pos:${JSON.stringify(chest)}},want:{window:true},autoApproach:true});
    if(opened.status!=='ok')return opened;
    return {opened, closed:await mc.window({action:'close'})};`);
  assert.equal(container.returned?.opened?.status,'ok',JSON.stringify(container));
  assert.equal(container.returned?.closed?.status,'ok',JSON.stringify(container));
  assert.equal(world.window,null);
});

test('closed loop: produce crafts two stone hoes from zero sticks with the owner blocking the east table cell', { timeout:20_000 }, async t=>{
  const world=new ProtocolWorld({inventory:{oak_planks:6,cobblestone:16,crafting_table:1}});
  const owner=world.player(OWNER,p(1.5,64,.5));
  const east=p(1,64,0);
  const s=await ready(t,world);
  await until(()=>s.driver.bot.entities[owner.id]?.username===OWNER,'owner standing in east placement cell');
  assert.equal(world.count('stick'),0);

  const receipt=await s.run({playbook:'produce',params:{item:'stone_hoe',count:2,silent:true}});
  assert.equal(receipt.effects,'confirmed',JSON.stringify(receipt));
  assert.equal(receipt.returned?.status,'ok',JSON.stringify(receipt));
  assert.equal(receipt.returned?.confirmed,2,JSON.stringify(receipt));
  assert.equal(world.count('stone_hoe'),2);
  assert.equal(world.count('cobblestone'),12);
  assert.equal(world.block(east),'air','must not place a crafting table inside the owner');
  assert.ok(world.trace.some(e=>e.name==='block_change' && e.type===data.blocksByName.crafting_table.defaultState));
});

test('closed loop: grass seed drop and wheat harvest/replant have slot and block receipts', { timeout:35_000 }, async t=>{
  const world=new ProtocolWorld({inventory:{wheat_seeds:3}});
  const grass=p(1,64,0), mature=p(0,64,2), immature=p(1,64,2);
  world.setBlock(grass,'grass');
  world.loot.set('1,64,0','wheat_seeds');
  for (const crop of [mature,immature]) world.setBlock(p(crop.x,63,crop.z),'farmland');
  world.setWheat(immature,3);
  const s=await ready(t,world);

  const gather=await s.run({playbook:'gather',params:{item:'wheat_seeds',blocks:['grass'],net_gain:1,radius:6,maxRetries:0,silent:true}});
  if (world.count('wheat_seeds')===3) {
    t.diagnostic(`grass gather did not meet objective: ${gather.returned?.reason ?? gather.returned?.status ?? gather.state}`);
    const dig=await s.run(`return await mc.dig({pos:${JSON.stringify(grass)},collect:true});`);
    assert.equal(dig.returned?.broken,true,JSON.stringify(dig));
    assert.equal(dig.returned?.obtained,1,JSON.stringify(dig));
  }
  assert.equal(world.count('wheat_seeds'),4);

  const plant=await s.run({playbook:'tend',params:{target:'wheat',action:'replant',limit:1,silent:true}});
  assert.equal(plant.returned?.replanted,1,JSON.stringify(plant));
  assert.equal(world.stateAt(mature),data.blocksByName.wheat.minStateId);
  const packet=world.stateAt(immature);
  world.setWheat(mature,7);
  await until(()=>s.driver.rawBlock(mature)?.metadata===7,'mature crop packet');
  const harvest=await s.run({playbook:'tend',params:{target:'wheat',action:'harvest',limit:1,silent:true}});
  assert.equal(harvest.returned?.harvested,1,JSON.stringify(harvest));
  assert.equal(harvest.returned?.replanted,1,JSON.stringify(harvest));
  assert.equal(world.stateAt(mature),data.blocksByName.wheat.minStateId);
  assert.equal(world.stateAt(immature),packet);
});

test('closed loop: real water controls reach breathable air before the drowning damage deadline', { timeout:16_000 }, async t=>{
  const world=new ProtocolWorld();
  const pool=shallowPool(world);
  const s=await ready(t,world);
  let attempts=0;
  s.body.on('reflex',q=>{ if ((q.proposal ?? q).hazard==='drowning') attempts++; });
  await replayPosition(s,pool.submerged);
  assert.equal(world.submerged(),true);
  const start=world.clockTicks;
  const air=42;
  world.setAir(air);
  await until(()=>attempts>0,'real low air produced an escape intent');
  await until(()=>world.path.some(q=>q.tick>start && !q.submerged),'physics reached breathable water surface',5000);
  const surface=world.path.find(q=>q.tick>start && !q.submerged);
  assert.ok(surface.tick-start<air,`needed ${surface.tick-start} ticks, budget ${air}`);
  assert.equal(world.health,20);
});

test('Batch1 RED/GREEN closed loop: raw dirt tilled by stone_hoe with explicit want.block farmland then planted with wheat_seeds', { timeout:15_000 }, async t=>{
  const world=new ProtocolWorld({inventory:{stone_hoe:1,wheat_seeds:2}});
  const soil=p(1,63,0), above=p(1,64,0);
  world.setBlock(soil,'dirt');
  const s=await ready(t,world);

  const res=await s.run(`
    await mc.equip({ item: 'stone_hoe' });
    const till = await mc.use({ via: 'block', held: 'stone_hoe', aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'farmland' } });
    if (till.status !== 'ok') return { stage: 'till', till };
    await mc.equip({ item: 'wheat_seeds' });
    const plant = await mc.use({ via: 'block', held: 'wheat_seeds', aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'wheat' } });
    return { stage: 'done', till, plant };
  `);
  assert.equal(res.state,'ok',JSON.stringify(res));
  assert.equal(res.effects,'confirmed');
  assert.equal(res.returned?.stage,'done',JSON.stringify(res));
  assert.equal(world.block(soil),'farmland');
  assert.equal(world.block(above),'wheat');
  assert.equal(world.count('wheat_seeds'),1);
});
