import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { openMcpFixture, stderrStress } from '../../scripts/offline-bench.mjs';
import { AUTONOMY_TIERS as T } from '../../dist/body/autonomy-stack.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { ERROR_CODES } from '../../dist/contracts/index.js';
import { CommandPolicy } from '../../dist/policy/index.js';
import { data, OWNER, point as p, ProtocolWorld, until } from './protocol-763-harness.js';
import { drownAndRespawn, replayAir, replayClock, replayHealth, replayPosition, shallowPool } from './replay-scenarios.js';

const distance = (a,b)=>Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
const key = ({x,y,z})=>`${x},${y},${z}`;
const ageless = data.blocksByName.wheat.minStateId;

async function ready(t,world,options={}) {
  const f=await openMcpFixture(world,{ syncWaitMs:2000, ...options });
  t.after(()=>f.close());
  assert.equal((await f.call('connect',{profile:'local'})).state,'ready');
  return f;
}

function assertOk(receipt) {
  assert.equal(receipt.state,'ok',JSON.stringify(receipt));
  return receipt.returned;
}

test('763 chaos: respawn air storm spares the foreground; a submerged trident threat does not stop real rescue', {timeout:15_000}, async t=>{
  const world=new ProtocolWorld({ticking:false});
  const pool=shallowPool(world);
  const f=await ready(t,world,{syncWaitMs:25});
  const {core,driver,body}=f.stack;
  await drownAndRespawn(f.stack,pool);
  const proposals=[];
  body.on('reflex',q=>proposals.push(q.proposal ?? q));
  driver.bot.physicsEnabled=false;
  const drowned=world.mob('drowned',pool.drowned,{held:'trident'});
  await until(()=>driver.bot.entities[drowned.id]?.equipment?.[0]?.name==='trident','drowned equipment packet');
  const work=f.run('await mc.wait({durationMs:700}); return "finished";','wading-foreground');
  const lease=await until(()=>core.arbiter.lease?.tier===T.COGNITIVE_TASK && core.arbiter.lease,'foreground lease');
  await replayPosition(f.stack,pool.wade);
  assert.equal(world.block(world.pose),'water');
  assert.equal(world.submerged(),false);
  for (let i=0;i<24;i++) await replayAir(f.stack,0,drowned.id);
  assert.equal(driver.ownAirSupply(),null,'no self sample after dry respawn');
  await replayAir(f.stack,300);
  await replayAir(f.stack,0,drowned.id);
  await replayHealth(f.stack,20);
  assert.equal(driver.ownAirSupply(),300,'late self packet survives the storm');
  assert.equal(assertOk(await work),'finished');
  assert.notEqual(lease.revokeReason,'preempted');
  assert.equal(proposals.filter(e=>e.hazard==='drowning' || e.id==='mc.attack').length,0);

  await replayPosition(f.stack,pool.submerged);
  assert.equal(world.submerged(),true);
  const trident=world.mob('trident',p(pool.submerged.x+3,pool.submerged.y+.9,pool.submerged.z),{
    objectData:drowned.id+1, velocity:{x:-4000,y:0,z:0},
  });
  const incoming=await until(()=>driver.bot.entities[trident.id]?.name==='trident' && driver.bot.entities[trident.id],'trident spawn packet');
  await replayHealth(f.stack,20);
  assert.ok(driver.threatSample().projectiles?.some(e=>e.id===trident.id),JSON.stringify({
    motion:incoming.velocity,pos:incoming.position,bot:driver.bot.entity.position,sample:driver.threatSample().projectiles,
  }));
  const start=world.clockTicks, air=42;
  driver.bot.physicsEnabled=true;
  world.setAir(air);
  world.startTicks();
  await until(()=>proposals.some(e=>e.hazard==='drowning'),'low air rescue selected');
  const surface=await until(()=>world.path.find(q=>q.tick>start && !q.submerged),'real physics reached breathable head space',4500);
  assert.ok(surface.tick-start<air,`surface at tick ${surface.tick-start}, air budget ${air}`);
  assert.equal(world.health,20);
  assert.equal(proposals.filter(e=>e.tier===T.COMBAT_DEFENSE && e.id==='mc.attack').length,0);
  assert.equal(world.trace.some(e=>e.name==='use_entity' && e.target===drowned.id && e.mouse===1),false);
});

test('same-episode vital backoff rejects repeated attempts without revoking a full MCP foreground job', {timeout:10_000}, async t=>{
  const body=new FakeBodyAdapter();
  body.hasActiveHazard=h=>h==='drowning';
  const execute=body.execute.bind(body);
  let attempts=0;
  body.execute=(id,args,op)=>{
    if (id!=='mc.move') return execute(id,args,op);
    attempts++;
    return {status:'blocked',reached:false,effects:'confirmed',reason:'swim_stalled'};
  };
  const f=await ready(t,new ProtocolWorld({ticking:false}),{body,syncWaitMs:25});
  const {core}=f.stack;
  const propose=()=>core.runReflex({
    epoch:core.epoch,stopGeneration:core.stopLatch.stopGeneration,sampleAt:Date.now(),
    id:'mc.move',tier:T.VITAL_ESCAPE,hazard:'drowning',regionKey:'0,16,0',exitKey:'0,64,0',
    stateSig:'rev:1:flow:0',args:{to:p(.5,64,.5)},
  });
  await propose();
  assert.equal(attempts,1);
  const work=f.run('await mc.wait({durationMs:500}); return "not stalled";','backoff-foreground');
  const lease=await until(()=>core.arbiter.lease?.tier===T.COGNITIVE_TASK && core.arbiter.lease,'cognitive lease');
  for (let i=0;i<5;i++) await propose();
  assert.equal(assertOk(await work),'not stalled');
  assert.equal(attempts,1);
  assert.ok(core.metricsSnapshot().smoothness.reflex.backoff_suppressions>=5);
  assert.notEqual(lease.revokeReason,'preempted');
});

test('763 chaos: dry detour beats a shallow bay but a water goal still reaches its cell', {timeout:15_000}, async t=>{
  const world=new ProtocolWorld();
  for(let x=3;x<=6;x++) for(let z=-1;z<=1;z++) world.setBlock(p(x,64,z),'water');
  const f=await ready(t,world);
  const move=to=>f.run(`return await mc.move({to:${JSON.stringify(to)},range:.6,route:'safe',timeoutMs:9000});`);
  const start=world.path.length;
  assert.equal(assertOk(await move(p(9.5,64,.5)))?.reached,true,JSON.stringify(world.pose));
  const bank=world.path.slice(start);
  assert.ok(bank.some(q=>q.x>3 && q.x<6));
  assert.equal(bank.some(q=>world.block(q)==='water'),false,'a dry bank is reachable');
  const swim=p(5.5,64,.5);
  assert.equal(assertOk(await move(swim))?.reached,true,JSON.stringify(world.pose));
  assert.ok(distance(swim,world.pose)<=.65);
  assert.equal(world.block(world.pose),'water','the objective itself has no dry endpoint');
});

test('763 chaos: prototype pickup retains a real break, and an omitted block receipt stays unknown', {timeout:16_000}, async t=>{
  const world=new ProtocolWorld({inventory:{diamond_shovel:1}});
  for (let x=-1;x<=6;x++) {
    world.setBlock(p(x,66,0),'bedrock');
    for (const z of [-1,1]) for (const y of [64,65]) world.setBlock(p(x,y,z),'bedrock');
  }
  for (const x of [-1,6]) for (const y of [64,65]) world.setBlock(p(x,y,0),'bedrock');
  const barrier=p(2,64,0);
  const f=await ready(t,world);
  const {driver}=f.stack;
  assert.equal(Object.hasOwn(driver,'runNavigation'),false);
  assert.equal(assertOk(await f.run("return await mc.equip({item:'diamond_shovel',destination:'hand'});"))?.equipped,true);
  for (const omit of [false,true]) {
    await replayPosition(f.stack,world.spawn);
    world.setBlock(barrier,'dirt');
    if (omit) world.omitBreakReceipt.add(key(barrier));
    const drop=world.drop(p(4.5,64.3,.5),'wheat_seeds');
    await until(()=>driver.bot.entities[drop.id]?.metadata?.[8] && driver.rawBlock(barrier)?.name==='dirt','obstacle and drop visible');
    const job=await f.run(`return await mc.move({entityId:${drop.id},route:'wilderness',maxBreak:1,maxPlace:0,timeoutMs:6500});`,'pickup');
    assert.equal(world.block(barrier),'air',JSON.stringify(job));
    if (omit) {
      assert.equal(job.effects,'unknown',JSON.stringify(job));
      assert.equal(job.returned?.effects,'unknown',JSON.stringify(job));
      assert.equal(driver.rawBlock(barrier)?.name,'dirt','client never got the confirming change');
    } else {
      assert.ok(job.returned?.edits?.broken>=1,JSON.stringify(job));
      assert.equal(job.returned?.effects,'confirmed',JSON.stringify(job));
      assert.equal(job.returned?.collected,true);
      assert.equal(job.returned?.obtained,1);
      assert.equal(world.count('wheat_seeds'),1);
    }
  }
});

test('763 chaos: named travel passes 16 nearer decoys and follows the moving owner at >84m', {timeout:30_000}, async t=>{
  const world=new ProtocolWorld({columns:[-1,7,-1,1]});
  for (let i=0;i<16;i++) world.player(`Decoy${i+1}`,p(4+i*4.7,64,-5.5));
  const old=p(84.9,64,.5), moved=p(91.9,64,2.5);
  const owner=world.player(OWNER,old);
  assert.ok(distance(old,world.spawn)>84);
  const f=await ready(t,world);
  const {driver}=f.stack;
  await until(()=>driver.bot.entities[owner.id]?.username===OWNER,'named target in client entity cache');
  const broad=assertOk(await f.run("return await mc.find({kind:'entities',category:'player',radius:96,limit:16});"));
  assert.equal(broad.length,16);
  assert.ok(broad.every(e=>e.id!==owner.id));
  const work=f.run({playbook:'travel',params:{player:OWNER,route:'safe',timeoutMs:25_000,silent:true}},'moving-owner');
  await until(()=>world.pose.x>35,'travel in flight',13_000);
  world.moveEntity(owner,moved);
  await until(()=>driver.bot.entities[owner.id]?.position.x===moved.x,'owner teleport arrived');
  const job=await work;
  assert.equal(assertOk(job)?.status,'ok',JSON.stringify(job));
  assert.ok(distance(world.pose,moved)<2.6,JSON.stringify(world.pose));
  assert.ok(distance(world.pose,old)>3);
});

test('763 chaos: zero-stick produce finds a grass-covered alternate to the owner-blocked east cell', {timeout:12_000}, async t=>{
  const world=new ProtocolWorld({inventory:{oak_planks:6,cobblestone:16,crafting_table:1}});
  const east=p(1,64,0), owner=world.player(OWNER,p(1.5,64,.5));
  const grass=[p(-1,64,0),p(0,64,1),p(0,64,-1)];
  for (const at of grass) world.setBlock(at,'grass');
  const f=await ready(t,world);
  await until(()=>f.stack.driver.bot.entities[owner.id]?.username===OWNER,'blocked east placement');
  assert.equal(world.count('stick'),0);
  const job=await f.run({playbook:'produce',params:{item:'stone_hoe',count:2,silent:true}});
  assert.equal(assertOk(job)?.confirmed,2,JSON.stringify(job));
  assert.equal(job.effects,'confirmed');
  assert.equal(world.count('stone_hoe'),2);
  assert.equal(world.block(east),'air');
  assert.equal(grass.filter(at=>world.block(at)==='crafting_table').length,1);
});

test('763 chaos: inferred flora yields seeds, explicit grass cannot take credit for a grass-item drop', {timeout:12_000}, async t=>{
  const world=new ProtocolWorld({inventory:{grass:4}});
  const fern=p(1,64,0);
  world.setBlock(fern,'fern');
  world.loot.set(key(fern),'wheat_seeds');
  const f=await ready(t,world);
  const gather=params=>f.run({playbook:'gather',params:{item:'wheat_seeds',net_gain:1,radius:8,silent:true,...params}});
  const inferred=await gather({maxBreakBudget:1});
  assert.equal(assertOk(inferred)?.status,'ok',JSON.stringify(inferred));
  assert.deepEqual(inferred.returned.confirmed,{wheat_seeds:1});
  assert.doesNotMatch(inferred.stderr ?? '',/"reason":"collected"/,'confirmed pickup is not a diagnostic');
  assert.equal(world.block(fern),'air');
  assert.equal(world.count('wheat_seeds'),1);
  assert.equal(world.count('grass'),4);

  const wrong=p(1,64,0), right=p(3,64,0), ignore=p(0,64,-1);
  for (const at of [wrong,right]) world.setBlock(at,'grass');
  world.setBlock(ignore,'fern');
  world.loot.set(key(wrong),'grass');
  world.loot.set(key(right),'wheat_seeds');
  await until(()=>f.stack.driver.rawBlock(right)?.name==='grass','new explicit grass patch');
  const explicit=await gather({blocks:['grass'],maxBreakBudget:2});
  assert.equal(assertOk(explicit)?.status,'ok',JSON.stringify(explicit));
  assert.deepEqual(explicit.returned.confirmed,{wheat_seeds:1});
  assert.equal(world.count('wheat_seeds'),2,'only wheat seeds meet the product goal');
  assert.equal(world.count('grass'),5,'the wrong-product drop actually entered the bag');
  assert.equal(world.block(ignore),'fern','the explicit source filter still applies');
});

test('763 chaos: stacked cane cascades across a real budget checkpoint and mission resume', {timeout:18_000}, async t=>{
  const world=new ProtocolWorld({inventory:{sugar_cane:2}});
  const stalks=[p(1,64,0),p(3,64,0),p(6,64,0)];
  for (const {x,z} of stalks) {
    world.setBlock(p(x,63,z+1),'water');
    for (let y=64;y<=66;y++) world.setBlock(p(x,y,z),'sugar_cane');
  }
  const f=await ready(t,world);
  // Delay a passive pickup's confirming slot update until the resumed
  // worker's first observation. Do not fake the collect or inventory delta.
  const send=world.send.bind(world), caneId=data.itemsByName.sugar_cane.id;
  let delayed, released=false;
  world.send=(name,packet)=>{
    if (!released && name==='set_slot' && packet.windowId===0 && packet.item?.itemId===caneId) delayed=packet;
    else send(name,packet);
  };
  const runner=f.stack.core.runner, start=runner.start.bind(runner);
  const segments=[];
  runner.start=(opts,dispatch)=>{
    if (opts?.playbook!=='gather') return start(opts,dispatch);
    const segment={params:opts.params};
    segments.push(segment);
    const handle=segments.length===1 ? start({...opts,maxWriteCalls:10},dispatch) : start(opts,async(id,args,ctx)=>{
      if (!released && id==='mc.observe' && args.what==='state') {
        await until(()=>delayed,'passive cane pickup between segments');
        released=true;
        send('set_slot',delayed);
        await until(()=>f.stack.driver.authoritativeCount('sugar_cane')===delayed.item.itemCount,'late slot confirmation');
      }
      return dispatch(id,args,ctx);
    });
    handle.done.then(out=>{ segment.returned=out.returned; });
    return handle;
  };
  const job=await f.run({playbook:'gather',params:{item:'sugar_cane',net_gain:9,radius:12,silent:true}},'cane-mission');
  assert.ok(segments.length>=2,JSON.stringify({segments,job}));
  assert.equal(segments[0].returned?.status,'checkpoint',JSON.stringify(segments));
  assert.equal(segments[0].returned?.reason,'budget_slice');
  assert.equal(segments[0].returned?.confirmed,0,'late slots were not yet credited');
  assert.ok(released && delayed.item.itemCount>2);
  assert.equal(assertOk(job)?.status,'ok',JSON.stringify({segments,job}));
  assert.deepEqual(job.returned.confirmed,{sugar_cane:9});
  assert.equal(world.count('sugar_cane'),11);
  for(const {x,z} of stalks) for(let y=64;y<=66;y++) assert.equal(world.block(p(x,y,z)),'air');
});

test('763 chaos: missing crop age is unsafe, immature crops survive, and each multi-tile sow uses one equip', {timeout:16_000}, async t=>{
  const world=new ProtocolWorld({inventory:{wheat_seeds:12}});
  const missing=p(1,64,0), young=p(0,64,-1);
  const ripe=[p(1,64,1),p(2,64,0)], empty=[p(-1,64,0),p(0,64,1),p(-1,64,1)];
  for (const at of [missing,young,...ripe,...empty]) world.setBlock(p(at.x,63,at.z),'farmland');
  for (const at of [missing,...ripe]) world.setWheat(at,7);
  world.setWheat(young,3);
  const f=await ready(t,world);
  const body=f.stack.body, execute=body.execute.bind(body);
  let stripped=0, equips=0;
  body.execute=async(id,args,op)=>{
    if (id==='mc.equip' && args.item==='wheat_seeds') equips++;
    const out=await execute(id,args,op);
    if (id==='mc.observe' && args.what==='blocks' && args.includeProps && out.blocks) {
      return {...out,blocks:out.blocks.map(b=>{
        if (!b.pos || key(b.pos)!==key(missing) || !Object.hasOwn(b.properties ?? {},'age')) return b;
        const {age,...properties}=b.properties;
        stripped++;
        return {...b,properties};
      })};
    }
    return out;
  };
  const tend=(action,limit)=>f.run({playbook:'tend',params:{target:'wheat',action,limit,silent:true}});
  const harvest=await tend('harvest',4);
  assert.ok(stripped>0,'missing-age observation was delivered');
  assert.equal(assertOk(harvest)?.harvested,2,JSON.stringify(harvest));
  assert.equal(harvest.returned.replanted,2);
  assert.equal(equips,1);
  assert.equal(world.stateAt(missing),ageless+7);
  assert.equal(world.stateAt(young),ageless+3);
  for (const at of ripe) assert.equal(world.stateAt(at),ageless);
  equips=0;
  assert.equal(f.stack.driver.snapshot().equipment.hand,'wheat_seeds');
  const plant=await tend('replant',empty.length);
  assert.equal(assertOk(plant)?.replanted,empty.length,JSON.stringify(plant));
  assert.equal(equips,0,'the confirmed held seed stack is reused for the next sow');
  for (const at of empty) assert.equal(world.stateAt(at),ageless);
});

test('MCP chaos: status questions never defer work, even without a local answer; directives still defer', {timeout:15_000}, async t=>{
  let now=Date.now();
  const body=new FakeBodyAdapter({inventory:{wheat_seeds:4}});
  const originalSnapshot=body.snapshot.bind(body);
  const inDanger=()=>({...originalSnapshot(),inWater:true,breathState:'danger',
    activeReflex:{tier:T.VITAL_ESCAPE,action:'mc.move',hazard:'drowning',target:null}});
  body.snapshot=inDanger;
  const execute=body.execute.bind(body);
  body.execute=(id,args,op)=>id==='mc.dig'
    ? {status:'unconfirmed',reason:'unconfirmed_effect',effects:'unknown',dispatch:'sent'}
    : execute(id,args,op);
  const f=await ready(t,new ProtocolWorld({ticking:false}),{
    body,ownerAck:true,ownerAckCooldownMs:0,commandPolicy:new CommandPolicy({clock:()=>now}),
  });
  const {core}=f.stack;
  core.ownerChat.clock=()=>now;
  const ask=text=>{
    now+=600;
    const before=core.events.seq;
    body.playerChat(OWNER,text);
    const ev=core.events.rows.find(({event})=>event.type==='query' && event.seq>before)?.event;
    assert.ok(ev,`query recorded: ${text}`);
    return ev.seq;
  };
  const query=seq=>core.events.rows.find(({event})=>event.seq===seq)?.event;
  const assertDeferred=async(seq,label)=>{
    const probe=await f.run('return true;',label);
    assert.equal(probe.state,'deferred',JSON.stringify(probe));
    assert.equal(probe.reason,'owner_query_pending');
    assert.equal(probe.owner_query_pending,seq);
  };
  const failure=await f.run("return await mc.window({action:'craft',item:'stone_hoe',count:1,useTable:false});",'bad-craft');
  assert.equal(failure.error?.code ?? failure.body_progress?.first_blocker?.code,'BAD_ARGUMENT',JSON.stringify(failure));
  const badContext=ask('你在干啥？');
  assert.match(query(badContext).local_ack_text,/参数|条件/);
  await f.events();
  const unknown=await f.run('return await mc.dig({pos:{x:1,y:64,z:0}});','unknown-break');
  assert.equal(unknown.effects,'unknown',JSON.stringify(unknown));
  assert.match(unknown.stderr ?? '',/UNCONFIRMED_EFFECT|unconfirmed_effect/i);

  for (const [question,expected] of [['你在干啥？',/水|浮|喘|呼吸/],['包里有小麦种子吗？',/小麦种子.*4|4.*小麦种子/]]) {
    const seq=ask(question), ev=query(seq);
    assert.equal(ev.local_answered,true,JSON.stringify(ev));
    assert.match(ev.local_ack_text,expected);
    if (question==='你在干啥？') assert.match(ev.local_ack_text,/没收到服务端确认/);
    const probe=await f.call('run_script',{code:'return true;',request_id:`locally-answered-${seq}`});
    assert.equal(assertOk(probe),true);
    assert.equal(probe.owner_query_pending,undefined);
    const page=await f.events();
    assert.ok(page.events.some(e=>e.seq===seq && e.local_answered===true && e.text===question));
  }

  body.snapshot=()=>({...originalSnapshot(),inWater:true,breathState:'stable',
    activeReflex:{tier:T.COMBAT_DEFENSE,action:'mc.attack',target:'elder_guardian'}});
  const combat=ask('你在干啥？');
  assert.match(query(combat).local_ack_text,/守卫者|敌怪/);
  await f.events();

  body.snapshot=()=>{ throw Error('snapshot unavailable'); };
  for (const question of ['你在干啥？','你在哪？']) {
    const missing=ask(question);
    assert.notEqual(query(missing).local_answered,true,JSON.stringify(query(missing)));
    body.snapshot=inDanger;
    const probe=await f.run('return true;','missing-context');
    assert.equal(assertOk(probe),true);
    assert.equal(probe.owner_query_pending,undefined);
    await f.events();
    body.snapshot=()=>{ throw Error('snapshot unavailable'); };
  }

  const gate=Promise.withResolvers();
  t.after(()=>gate.resolve());
  body.waitForSpawn=()=>gate.promise;
  body.emit('lifecycle',{epoch:core.epoch,type:'respawn'});
  await until(()=>core.state==='spawning','waiting for spawn snapshot');
  const deferred=ask('你在哪？');
  assert.notEqual(query(deferred).local_answered,true);
  body.pos=p(17,69,-11);
  body.snapshot=originalSnapshot;
  gate.resolve();
  await until(()=>core.state==='ready' && query(deferred)?.local_answered,'deferred answer used READY state');
  assert.match(query(deferred).local_ack_text,/17[、,， ]+69[、,， ]+-11/);
  assert.ok((await f.events()).events.some(e=>e.seq===deferred && e.local_answered===true));

  const directive=ask('别挖了，去打怪');
  assert.equal(query(directive).owner_intent,'directive');
  await assertDeferred(directive,'priority-directive');
  assert.notEqual(query(directive).local_answered,true);
  await f.events();
  ask('别做了停下');
  assert.equal(core.stopLatch.halted,true);
  const generation=core.stopLatch.stopGeneration;
  for (const type of ['respawn','dimension']) {
    const epoch=core.epoch;
    body.emit('lifecycle',{epoch,type,dimension:type==='dimension'?'the_nether':'overworld'});
    await until(()=>core.epoch>epoch && core.state==='ready',`READY after ${type}`);
    assert.equal(core.stopLatch.halted,true);
    assert.equal(core.stopLatch.stopGeneration,generation);
  }
  assert.ok(body.chatLines.length>=3);
  for (const line of body.chatLines) {
    assert.doesNotMatch(line,/\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b/);
    for (const code of Object.values(ERROR_CODES)) assert.ok(!line.includes(code),line);
  }
});

test('763 chaos: owner-near requires at least 90 seconds away', {timeout:10_000}, async t=>{
  const world=new ProtocolWorld({ticking:false});
  const far=p(25.5,64,.5), near=p(2.5,64,.5);
  const owner=world.player(OWNER,far);
  const f=await ready(t,world);
  const {body,driver}=f.stack;
  driver.bot.physicsEnabled=false;
  await until(()=>driver.bot.entities[owner.id]?.username===OWNER,'owner initially out of range');
  const clock=replayClock();
  t.after(()=>clock.close());
  const arrivals=[];
  body.on('environment',ev=>{ if(ev.type==='owner_near') arrivals.push(Date.now()); });
  const move=async at=>{
    const received=once(driver.bot._client,'entity_teleport');
    world.moveEntity(owner,at);
    await received;
    await replayHealth(f.stack,20);
  };
  await replayHealth(f.stack,20);
  clock.add(90_100);
  await move(near);
  assert.equal(arrivals.length,1);
  await move(far);
  clock.add(89_000);
  await move(near);
  assert.equal(arrivals.length,1,'brief absence cannot greet again');
  await move(far);
  clock.add(90_100);
  await move(near);
  assert.equal(arrivals.length,2);
  assert.ok(arrivals[1]-arrivals[0]>=90_000);
});

test('MCP chaos: 101 expected misses fold, the uncertain break survives, and no status lookup is needed', {timeout:10_000}, async t=>{
  const world=new ProtocolWorld();
  const f=await ready(t,world);
  const far=Array.from({length:80},(_,i)=>p(8+i%10,64,5+Math.floor(i/10)));
  const air=Array.from({length:21},(_,i)=>p(i,70,2));
  const at=p(1,64,0);
  const job=await stderrStress(f,far,air,at);
  assert.equal(world.block(at),'air','server applied the omitted change');
  assert.equal(job.effects,'unknown');
  assert.ok(Buffer.byteLength(job.stderr,'utf8')<2048,job.stderr);
  assert.match(job.stderr,/out_of_reach/);
  assert.match(job.stderr,/\bair\b/);
  assert.match(job.stderr,/"effects":"unknown"|UNCONFIRMED_EFFECT/);
  const metrics=f.stack.core.metricsSnapshot();
  assert.equal(metrics.smoothness.receipt_outcomes.recovery_lookups,0);
});
