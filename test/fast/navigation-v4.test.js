import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import minecraftData from 'minecraft-data';
import { Vec3 } from 'vec3';
import { notSent, PlacementVerifier, verifyPlacement } from '../../dist/body/placement-verifier.js';
import { BlockWritePolicy } from '../../dist/policy/block-write-policy.js';
import { ContractError } from '../../dist/contracts/index.js';
import { TerrainView, cell, offset } from '../../dist/body/navigation/terrain.js';
import { footprintSupports, jumpCorridor, verifyNavigationStep } from '../../dist/body/navigation/corridor.js';
import { naturalWaterLanding, NavigationMovements, routeSpec, safeClearance, startMove } from '../../dist/body/navigation/movements.js';
import { Goals } from '../../dist/body/navigation/goals.js';
import { Executor } from '../../dist/body/navigation/executor.js';
import { Locomotion } from '../../dist/body/navigation/locomotion.js';
import { findDrowningBreachCandidates } from '../../dist/body/reflex/breath-plan.js';

const p=(x,y=64,z=0)=>({x,y,z});
const key=({x,y,z})=>`${x},${y},${z}`;
const unknown={code:'UNCONFIRMED_EFFECT',details:{effects:'unknown',dispatch:'inDoubt'}};
const fenced=err=>err.details?.dispatch==='notSent' && err.details.reason==='write_fence';
const rejectUnknown=work=>assert.rejects(work,err=>err.code===unknown.code &&
  err.details.effects===unknown.details.effects && err.details.dispatch===unknown.details.dispatch);
const wrongSend=()=>assert.fail('the fenced cell must not send');
const require=createRequire(import.meta.url), data=minecraftData('1.20.1');
const Block=require('prismarine-block')('1.20.1');
const {Physics,PlayerState}=createRequire(require.resolve('mineflayer/package.json'))('prismarine-physics');

function course(defaultBlock=()=>'air') {
  const states=new Map();
  const getBlock=pos=>{
    const at=cell(pos), k=key(at), id=states.has(k)?states.get(k):data.blocksByName[defaultBlock(at)].defaultState;
    if (id===null) return null;
    const block=Block.fromStateId(id,0);
    block.position=new Vec3(at.x,at.y,at.z);
    return block;
  };
  const put=(at,name,props={})=>{
    if (name===null) {states.set(key(at),null);return;}
    const block=Block.fromStateId(data.blocksByName[name].defaultState,0);
    states.set(key(at),Block.fromProperties(name,{...block.getProperties(),...props},0).stateId);
  };
  return {terrain:new TerrainView({blockAt:getBlock},data),getBlock,put};
}

test('safe clearance admits natural banks only at the water exit',()=>{
  const {terrain}=course();
  for (const name of ['sand','red_sand','gravel','mud','podzol','mycelium','snow_block','terracotta',
    'andesite','granite','diorite','deepslate','tuff']) {
    const block=terrain.describe(name);
    assert.equal(safeClearance(block,{bank:true}),true,name);
    assert.equal(safeClearance(block),false,name);
  }
  for (const name of ['stone_bricks','chest','farmland','red_bed','oak_door','oak_planks']) {
    assert.equal(safeClearance(terrain.describe(name),{bank:true}),false,name);
  }
  assert.equal(safeClearance(terrain.describe({name:'oak_leaves',properties:{persistent:true}})),false);
});

test('combat navigation verifies exact feet, headroom, downhill budget and braking room',()=>{
  const {terrain,put}=course(({y})=>y<64?'stone':'air');
  const from=p(.42,64,.53), to=p(1.47,64,.56);
  const step=overrides=>verifyNavigationStep({from,to,terrain,...overrides});
  assert.deepEqual(step(),{pos:to,jump:false});
  assert.equal(step({inside:q=>q.x<=to.x}),null,'braking crosses the leash');
  put(p(1,64,0),'stone_slab',{type:'bottom'});
  assert.deepEqual(step(),{pos:{...to,y:64.5},jump:false});
  put(p(1,64,0),'stone');
  assert.deepEqual(step(),{pos:{...to,y:65},jump:true});
  put(p(0,67,0),'stone');
  assert.equal(step(),null,'the jump apex clips the ceiling');
  assert.equal(step({to:from,kind:'hold'}).jumpClear,false);
  put(p(1,64,0),'water');
  assert.equal(step(),null,'the body sweep enters water');
  put(p(1,64,0),'air');
  put(p(1,63,0),'air');
  assert.equal(step({maxDropDown:0}),null);
  assert.deepEqual(step(),{pos:{...to,y:63},jump:false});
  put(p(2,63,0),'air');
  put(p(2,62,0),'air');
  assert.equal(step({to:p(1.8,64,.56),velocity:p(.2,0,0)}),null,'braking beyond a supported landing would step off the lip');
});

// Observe the same Java 1.20.1 player physics independently of the navigation
// witness. Production code can only move the body through the control inputs.
async function practice(world,start) {
  const {NavigationEngine}=await import('../../dist/body/navigation/engine.js');
  const body=Object.assign(new EventEmitter(),{epoch:1});
  const bot=new EventEmitter(), frames=[];
  const controls=Object.fromEntries(['forward','back','left','right','jump','sprint','sneak'].map(k=>[k,false]));
  const physics=Physics(data,world);
  const entity={yaw:0,pitch:0,height:1.8,width:.6,eyeHeight:1.62,onGround:true,effects:{}};
  let ticking=false, ms=0;
  for (const [name,initial] of [['position',p(start.x,start.y,start.z)],['velocity',p(0,0,0)]]) {
    let value=Object.freeze(new Vec3(initial.x,initial.y,initial.z));
    Object.defineProperty(entity,name,{
      get:()=>value,set:next=>{assert.ok(ticking,`unauthorized ${name} write`);value=Object.freeze(next);},
    });
  }
  Object.assign(bot,{entity,entities:{},version:'1.20.1',registry:data,inventory:{slots:[]},physics,jumpTicks:0,jumpQueued:false,
    setControlState:(name,on)=>{controls[name]=on;},
    clearControlStates:()=>{for (const name in controls) controls[name]=false;},
    lookAt:target=>{const at=entity.position;entity.yaw=Math.atan2(at.x-target.x,at.z-target.z);},
  });
  const engine=new NavigationEngine({bot,body,terrain:world.terrain,blockPolicy:new BlockWritePolicy(),
    worldProfile:'local',dimension:()=>'overworld',now:()=>ms,rawBlock:world.getBlock,
    sendDig:()=>assert.fail('safe travel sent a dig'),verifier:new PlacementVerifier(body),
    sleep:async duration=>{
      for (let dt=0;dt<duration;dt+=50) {
        ms+=50;ticking=true;
        try {physics.simulatePlayer(new PlayerState(bot,controls),world).apply(bot);}
        finally {ticking=false;}
        frames.push({pos:entity.position,onGround:entity.onGround,controls:{...controls}});
        bot.emit('physicsTick');
      }
    }});
  const run=(goal,options={},ctx={})=>engine.run(goal.isEnd?goal:Goals.stand(goal),{mode:'safe',allowParkour:false,...options},{epoch:1,...ctx});
  return {run,frames,entity,controls};
}

function wire(options={}) {
  const body=new EventEmitter(), inventory=new Map([['oak_door',3],['oak_planks',3]]);
  let seq=0;
  Object.assign(body,{
    epoch:1,authoritativeCount:item=>inventory.get(item)??0,authoritativeInventorySeq:()=>seq,
  });
  const verifier=new PlacementVerifier(body,{timeoutMs:20,digConfirmTimeoutMs:20,...options});
  const block=(pos,state,stateId,properties={},epoch=body.epoch)=>
    body.emit('serverBlock',{epoch,pos,state,stateId,properties});
  const slot=(item,count,epoch=body.epoch)=> {
    inventory.set(item,count);
    body.emit('serverInventory',{epoch,seq:++seq});
  };
  const advanceEpoch=()=>{
    body.epoch++;
    body.emit('epoch',body.epoch);
  };
  return {body,verifier,block,slot,advanceEpoch,inventory};
}

const base=p(1), top=p(1,65);
const door={
  epoch:1,pos:base,expectedState:'oak_door',
  footprint:[
    {pos:base,expectedStates:['oak_door'],expectedProps:{half:'lower'},allowedStateIds:[11]},
    {pos:top,expectedStates:['oak_door'],expectedProps:{half:'upper'},allowedStateIds:[12]},
  ],
};
const assertDoorFenced=verifier=>assert.deepEqual([...verifier.uncertainCells].sort(),[key(base),key(top)].sort());

test('V4 multi-cell placement requires all same-epoch server blocks and one authoritative material debit',async()=>{
  const {body,verifier,block,slot,inventory}=wire();
  let sent=0, settled=false;
  const receipt=verifier.place(door,()=>{sent++;}).then(r=>{settled=true;return r;});
  await assert.rejects(verifier.verifyDig({epoch:1,pos:top},wrongSend),fenced); // Upper half reserved before dispatch.
  block(top,'oak_door',12,{half:'upper'},0);
  body.emit('blockUpdate',{pos:top,state:'oak_door',stateId:12,properties:{half:'upper'}});
  block(base,'oak_door',11,{half:'lower'});
  inventory.set('oak_door',2); // A count alone is not an inbound slot witness.
  await Promise.resolve();
  assert.equal(settled,false);
  slot('oak_door',2,0);
  block(top,'oak_door',12,{half:'upper'});
  await Promise.resolve();
  assert.equal(settled,false);
  slot('oak_door',2);
  assert.deepEqual(await receipt,{pos:base,block:'oak_door',confirmed:true,effects:'confirmed'});
  assert.equal(sent,1);
  assert.equal(body.listenerCount('serverBlock'),0);
  assert.equal(body.listenerCount('serverInventory'),0);
});

test('V4 wrong state id or orientation, timeout, and rollback retain the entire footprint',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const [stateId,properties] of [[17,{half:'upper'}],[12,{half:'lower'}],[null,{}]]) {
    const {verifier,block,slot}=wire();
    const action=verifier.place(door,()=>{block(base,'oak_door',11,{half:'lower'});});
    const rejected=rejectUnknown(action);
    if (stateId===null) t.mock.timers.tick(20);
    else block(top,'oak_door',stateId,properties);
    await rejected;
    assertDoorFenced(verifier);
    await assert.rejects(verifier.place({epoch:1,pos:top,expectedState:'oak_planks'},wrongSend),fenced);
    block(base,'air',0); // A rollback wins over an earlier match.
    block(top,'oak_door',12,{half:'upper'});
    slot('oak_door',1); // A debit of two cannot prove this single dispatch.
    assertDoorFenced(verifier);
    slot('oak_door',2);
    block(base,'oak_door',11,{half:'lower'});
    assertDoorFenced(verifier);
    block(base,'air',0);
    slot('oak_door',3);
    slot('oak_door',2);
    assertDoorFenced(verifier);
    block(base,'oak_door',11,{half:'lower'});
    assert.equal(verifier.uncertainCells.size,0);
    await rejectUnknown(action);
  }
});

test('V4 interrupted footprint can become usable after full inbound observation, never retrospectively successful',async()=>{
  const {verifier,slot}=wire();
  const stop=new AbortController();
  const write=verifier.place({...door,signal:stop.signal},()=>{});
  const rejected=rejectUnknown(write);
  stop.abort();
  await rejected;
  assertDoorFenced(verifier);
  const observation=(pos,half,stateId)=>({epoch:1,pos,state:'oak_door',stateId,properties:{half}});
  const lower=observation(base,'lower',11), upper=observation(top,'upper',12);
  await assert.rejects(verifier.place({...door,observedExisting:[lower,upper]},wrongSend),fenced);
  slot('oak_door',2);
  await assert.rejects(verifier.place({...door,observedExisting:lower},wrongSend),fenced);
  assertDoorFenced(verifier);
  assert.deepEqual(await verifier.place({...door,observedExisting:[lower,upper]},wrongSend),{
    pos:base,block:'oak_door',confirmed:false,alreadySatisfied:true,effects:'confirmed',
  });
  assert.equal(verifier.uncertainCells.size,0);
  await rejectUnknown(write);
});

test('V4 later same-material consumption preserves the earlier debit through a delayed block receipt',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {body,verifier,block,slot}=wire(), late=p(2), fresh=p(3);
  const receiptScope=packet=>packet.epoch===body.epoch;
  const first=verifier.place({epoch:1,pos:late,expectedState:'oak_planks',before:3,receiptScope},()=>{});
  const timedOut=rejectUnknown(first);
  t.mock.timers.tick(20);await timedOut;
  slot('oak_planks',2);
  const second=verifier.place({epoch:1,pos:fresh,expectedState:'oak_planks',before:2,receiptScope},()=>{
    slot('oak_planks',1);block(fresh,'oak_planks',4);
  });
  assert.equal((await second).confirmed,true);
  assert.ok(verifier.uncertainCells.has(key(late)));
  block(late,'oak_planks',4);
  assert.equal(verifier.uncertainCells.size,0);
  await rejectUnknown(first);
});

test('V4 only a breathable endpoint is an air route, including an adjacent dry ledge',()=>{
  const water=course(()=> 'stone'), start=new Vec3(.5,50,.5);
  for(let y=50;y<85;y++)water.put(p(0,y),'water');
  const bot={entity:{position:start,eyeHeight:1.62},oxygenLevel:6};
  const swim=new Locomotion({bot,t:water.terrain});
  assert.equal(swim.airRoute(),null);
  assert.equal(swim.hazard(),'drowning');
  const {air,ascent}=swim.drowningPaths();
  assert.deepEqual(air,[]);
  assert.ok(ascent.ascentOnly && ascent.pos.y>start.y && ascent.route.every(e=>e.motion==='swim_up'));
  assert.equal(water.terrain.breathable(swim.eye(new Vec3(.5,ascent.pos.y,.5))),false);

  const ledge=course(()=> 'stone');
  for(const y of [50,51]) {ledge.put(p(0,y),'water');ledge.put(p(1,y),'air');}
  const side=new Locomotion({bot,t:ledge.terrain});
  const route=side.airRoute();
  assert.deepEqual(route,[{...p(1,50),motion:'escape'}]);
  assert.equal(ledge.terrain.breathable(side.eye(new Vec3(1.5,50,.5))),true);
});

test('repro 2a | drowningPaths expands breathable water surface to find dry shore ledges including 1-block slab banks and exports isStableWaterExit',async()=>{
  const {isStableWaterExit}=await import('../../dist/body/navigation/locomotion.js');
  // Open-sky pool at x=0,y=63..64 water with dry stone bank at x=1,y=64 and 1-block higher slab bank at x=-1,y=65.5
  const pool=course(({x,y,z})=>{
    if (y<=62) return 'stone';
    if (x===0 && (y===63 || y===64) && z===0) return 'water';
    if (x===-1 && (y===63 || y===64) && z===0) return 'stone';
    return 'air';
  });
  pool.put(p(-1,65),'stone_slab',{type:'bottom'});
  const bot={entity:{position:new Vec3(.5,64,.5),eyeHeight:1.62,onGround:false,velocity:new Vec3(0,0,0)},oxygenLevel:10};
  const loc=new Locomotion({bot,t:pool.terrain});
  const paths=loc.drowningPaths();
  assert.ok(paths.air.length>0);
  assert.equal(paths.air[0].route.at(-1)?.motion,'escape','breathable water surface must expand to dry shore within breath budget');

  assert.equal(isStableWaterExit(pool.terrain,{position:new Vec3(1.5,63,.5),onGround:true,eyeHeight:1.62},loc),true);
  assert.equal(isStableWaterExit(pool.terrain,{position:new Vec3(.5,64,.5),onGround:false,eyeHeight:1.62},loc),false);

  // Verify 1-block higher slab bank (65.5 vs water surface 64.89) is reachable when stone at x=1 is walled off
  pool.put(p(1,64),'stone'); pool.put(p(1,65),'stone');
  const slabPaths=loc.drowningPaths();
  assert.equal(slabPaths.air[0].route.at(-1)?.motion,'escape');
  assert.equal(slabPaths.air[0].pos.x,-1);
  assert.equal(slabPaths.air[0].pos.y,65.5);

  const shallow=course(({y})=>y<=63?'stone':'air');
  shallow.put(p(0,64),'water');
  const shallowLoc=new Locomotion({bot:{entity:{position:new Vec3(.5,64,.5),eyeHeight:1.62,onGround:true},oxygenLevel:20},t:shallow.terrain});
  assert.equal(isStableWaterExit(shallow.terrain,shallowLoc.entity,shallowLoc),true);
  assert.equal(isStableWaterExit(shallow.terrain,shallowLoc.entity,shallowLoc,{dryOnly:true}),false);
});

test('V4 executor keeps both halves armed until a complete, current door receipt',async()=>{
  const world=course(q=>q.y<64?'stone':'air'), lower=p(1), upper=p(1,65), body=new EventEmitter();
  for(const [q,half] of [[lower,'lower'],[upper,'upper']])
    world.put(q,'oak_door',{half,open:false,facing:'east'});
  const bot=Object.assign(new EventEmitter(),{entity:{position:new Vec3(.5,64,.5)},lookAt(){},clearControlStates(){}});
  let ms=0, sent=0;
  const emit=(q,half,epoch=1,open=true)=>{
    const desc=world.terrain.describe({name:'oak_door',properties:{half,open,facing:'east'}});
    const packet={pos:q,epoch,state:desc.name,stateId:desc.stateId,properties:desc.properties};
    if(epoch===1){world.put(q,'oak_door',{half,open,facing:'east'});assert.equal(ex.serverBlock(packet),open);}
    body.emit('serverBlock',packet);
  };
  const ex=new Executor({bot,body,terrain:world.terrain,blockPolicy:new BlockWritePolicy(),worldProfile:'local',
    dimension:()=> 'overworld',now:()=>ms,useDoor:()=>{sent++;emit(lower,'lower');},
    sleep:async delay=>{
      ms+=delay;
      assert.equal(ex.edits.opened,0);assert.equal(ex.pendingWrite.action,'use');
      if(ms===25){emit(upper,'upper',0);emit(lower,'lower');}
      if(ms===50){emit(lower,'lower',1,false);emit(upper,'upper');}
      if(ms===75)emit(lower,'lower');
    }},routeSpec({mode:'wilderness'}),{epoch:1,dimension:'overworld',guard(){}},{opened:0});
  await ex.open(lower);
  assert.deepEqual([sent,ms,ex.edits.opened,ex.pendingWrite,ex.changeSeq],[1,75,1,null,1]);
});

test('V4 diagnostic eviction past 64 retains the oldest write fence and its receipt routing',async()=>{
  const {body,verifier,block,slot}=wire();
  for (let x=0;x<65;x++) {
    const stop=new AbortController();
    const pending=rejectUnknown(verifier.place({epoch:1,pos:p(x),expectedState:'oak_planks',before:3,signal:stop.signal},()=>{}));
    stop.abort();
    await pending;
  }
  assert.equal(verifier.uncertainPlacements.size,64);
  assert.equal(verifier.uncertainPlacements.has(key(p(0))),false);
  assert.equal(verifier.uncertainCells.size,65);
  assert.equal(body.listenerCount('serverBlock'),1);
  await assert.rejects(verifier.place({epoch:1,pos:p(0),expectedState:'oak_planks'},wrongSend),fenced);
  block(p(0),'oak_planks',4);
  assert.equal(verifier.uncertainCells.has(key(p(0))),true);
  slot('oak_planks',2);
  assert.equal(verifier.uncertainCells.has(key(p(0))),false);
  assert.equal(verifier.uncertainCells.size,64);

  // An identical subsequent slot snapshot cannot spend that same decrement a second time.
  block(p(1),'oak_planks',4);
  slot('oak_planks',2);
  slot('oak_planks',1);
  slot('oak_planks',2);
  assert.equal(verifier.uncertainCells.has(key(p(1))),true);
});

test('V4 fence quota covers active and unresolved writes even with zero diagnostic entries',async()=>{
  const {body,verifier,block,advanceEpoch}=wire({maxFencedCells:3,maxUncertainPlacements:0});
  const stop=new AbortController();
  const placing=rejectUnknown(verifier.place({...door,signal:stop.signal},()=>{}));
  const digging=rejectUnknown(verifier.verifyDig({epoch:1,pos:p(2),prevStateId:42},()=>{block(p(2),'stone',42);}));
  await assert.rejects(verifier.place({epoch:1,pos:p(3),expectedState:'oak_planks'},wrongSend),fenced);
  await digging;
  stop.abort();
  await placing;
  assert.equal(verifier.uncertainPlacements.size,0);
  assert.equal(verifier.uncertainDigs.has(key(p(2))),true);
  assert.deepEqual([...verifier.uncertainCells].sort(),[key(base),key(top),key(p(2))].sort());
  await assert.rejects(verifier.verifyDig({epoch:1,pos:p(3)},wrongSend),fenced);
  block(p(3),'air',0); block(p(2),'air',0,{},0); block(p(2),'stone',41); block(p(2),'air',42);
  assert.equal(verifier.uncertainDigs.has(key(p(2))),true);
  block(p(2),'water',5);
  assert.equal(verifier.uncertainDigs.size,0);
  assertDoorFenced(verifier);
  const stale=rejectUnknown(verifier.verifyDig({epoch:1,pos:p(3)},()=>{}));
  advanceEpoch();
  await stale;
  assert.equal(verifier.uncertainCells.size,0);
  assert.equal(body.listenerCount('serverBlock'),0);
  assert.equal(body.listenerCount('serverInventory'),0);
});

test('V4 proven no-dispatch errors release reservations; a post-dig rollback keeps the fence',async()=>{
  const {body,verifier,block}=wire();
  const pos=p(0), place={epoch:1,pos,expectedState:'oak_planks'}, dig={epoch:1,pos,prevStateId:42};
  const noDispatch=notSent(new ContractError('OUT_OF_REACH','Pose changed before dispatch.'));
  const refused=err=>err===noDispatch && err.details.dispatch==='notSent';
  for (const send of [()=>{throw noDispatch;},()=>Promise.reject(noDispatch)]) {
    await assert.rejects(verifier.place(place,send),refused);
    await assert.rejects(verifier.verifyDig(dig,send),refused);
    assert.equal(verifier.uncertainCells.size,0);
    assert.equal(body.listenerCount('serverBlock'),0);
  }

  const after=new Error('pickup failed');
  await assert.rejects(verifier.verifyDig(dig,()=>block(pos,'air',0),()=>{
    throw after;
  }),err=>err===after);
  assert.equal(verifier.uncertainCells.size,0,'a known break does not become unknown on pickup failure');
  await rejectUnknown(verifier.verifyDig(dig,()=>block(pos,'air',0),()=>{
    block(pos,'stone',42);
    throw after;
  }));
  assert.equal(verifier.uncertainDigs.has(key(pos)),true);
});

test('V4 an unresolved dig ignores same-coordinate proofs from a different dimension',async()=>{
  const {body,verifier,block}=wire();
  let dimension='overworld';
  body.dimension=()=>dimension;
  const pos=p(0), opts={epoch:1,pos,prevStateId:42};
  await rejectUnknown(verifier.verifyDig(opts,()=>block(pos,'stone',42)));
  body.emit('serverBlock',{epoch:1,pos,state:'air',stateId:0,dimension:'the_nether'});
  dimension='the_nether';
  block(pos,'air',0);
  assert.equal(verifier.uncertainDigs.has(key(pos)),true);
  dimension='overworld';
  block(pos,'air',0);
  assert.equal(verifier.uncertainCells.size,0);
});

test('V4 multi-cell placement dispatch checks protected and occupied cells beyond the anchor',async()=>{
  const {body,verifier}=wire();
  const world=course();
  world.put(base,'oak_door',{half:'lower',facing:'north'});
  world.put(top,'oak_door',{half:'upper',facing:'north'});
  const footprint=door.footprint.map(spec=>({...spec,allowedStateIds:[world.terrain.at(spec.pos).stateId]}));
  const packet={epoch:1,pos:base,block:'oak_door'};
  const queried=[];
  let protectedUpper=true, candidates=[];
  Object.assign(body,{sendPlacement:wrongSend,terrain:()=>world.terrain,nearbyEntities:()=>candidates,
    authorize:(action,pos)=>{
      queried.push([action,key(pos)]);
      if (protectedUpper && key(pos)===key(top)) throw new ContractError('PROTECTED_REGION','Upper half is protected.');
    }});
  const place=()=>verifyPlacement(body,verifier,packet,{guard(){}},{footprint});
  await assert.rejects(place(),err=>err.code==='PROTECTED_REGION' && err.details.dispatch==='notSent');
  assert.deepEqual(queried,[['place',key(base)],['place',key(top)]]);
  protectedUpper=false;
  candidates=[{name:'player',type:'player',pos:p(top.x+.5,top.y,top.z+.55),width:.8,height:1.8}];
  await assert.rejects(place(),err=>err.details.reason==='occupied_by_entity' &&
    err.details.dispatch==='notSent' && key(err.details.pos)===key(top));
  assert.equal(verifier.uncertainCells.size,0);
});

test('V4 foot rectangle recovers 0.01, 0.15 and 0.29 block overhangs; contact alone carries no weight',async()=>{
  const world=course(({x,y,z})=>x===0 && y===63 && z>=0 && z<=3?'stone':'air');
  for (const overhang of [.01,.15,.29,.30,.31]) {
    const feet=p(1+overhang,64,.5), supported=overhang<.3;
    assert.equal(Boolean(footprintSupports(world.terrain,feet).length),supported,`overhang ${overhang}`);
    const bot=await practice(world,feet), result=await bot.run(p(0,64,2));
    assert.equal(result.reached,supported,JSON.stringify(result));
    if (supported) {
      const first=bot.frames.find(frame=>frame.controls.forward);
      assert.ok(first?.controls.sneak && !first.controls.jump && first.pos.x<feet.x,`overhang ${overhang}`);
      assert.deepEqual(cell(bot.entity.position),p(0,64,2));
    } else {
      assert.equal(result.diagnosis.code,'start_unsettled');
      assert.deepEqual(bot.frames,[]);
    }
  }
  world.put(p(1,65),'bedrock');
  assert.equal(footprintSupports(world.terrain,p(1.15,64,.5)).length,0,'the overhanging body must also be clear');
});

test('V4 continuous three-cell stair treads clip the jump and carry safe travel up and back down',async()=>{
  const stairs=height=>course(({x,y,z})=>
    (x<0 || x>3 || z!==0 || y<64+x || y>=64+x+height)?'bedrock':'air');
  const roomy=stairs(3), low=stairs(2);
  for (let x=0;x<3;x++) {
    const a=p(x,64+x), b=offset(a,1,1,0);
    const proof=jumpCorridor(roomy.terrain,a,b);
    assert.ok(proof && proof.crest>=b.y && proof.crest<b.y+.252,`tread ${x}`);
    assert.equal(jumpCorridor(low.terrain,a,b),null);
  }
  const testStairs=await practice(roomy,p(.5,64,.5));
  const up=await testStairs.run(p(3,67));
  assert.equal(up.reached,true,JSON.stringify(up));
  assert.deepEqual(up.edits,{broken:0,placed:0,opened:0});
  const down=await testStairs.run(p(0));
  assert.equal(down.reached,true,JSON.stringify(down));
  assert.deepEqual(cell(testStairs.entity.position),p(0));
  const blocked=await practice(low,p(.5,64,.5));
  assert.equal((await blocked.run(p(1,65))).reached,false);
  assert.ok(blocked.frames.every(frame=>!frame.controls.jump));
});

test('V4 natural water landing needs two actual still water layers, a clear fall and a breathable outlet',()=>{
  const rim=p(0,68), pool=p(1), below=offset(pool,0,-1,0);
  const well=()=>{
    const map=course(({y})=>y<64?'bedrock':'air');
    map.put(offset(rim,0,-1,0),'stone');
    for (const at of [pool,below]) map.put(at,'water',{level:0});
    return map;
  };
  const land=(world,options={})=>naturalWaterLanding(world.terrain,rim,pool,{waterDrop:6,oxygenLevel:20,...options});
  const edges=(world,options={})=>{
    const moves=new NavigationMovements({terrain:world.terrain.cached(),spec:routeSpec({mode:'safe',allowParkour:false,
      maxDropDown:1,...options}),blockPolicy:new BlockWritePolicy(),worldProfile:'local',dimension:'overworld',
    goal:Goals.stand(p(2)),oxygenLevel:options.oxygenLevel});
    return [...moves.neighbors(moves.graph.identify(rim))].filter(Boolean);
  };
  const dive=(world,options)=>edges(world,options).find(e=>e.motion==='dive' && key(e)===key(pool));
  const open=well(), proof=land(open);
  assert.ok(proof && proof.outlet.medium==='ground');
  const edge=dive(open);
  assert.ok(edge?.waterLanding && edge.toPlace.length===0 && edge.toBreak.length===0);
  assert.equal(dive(open,{allowWater:false}),undefined);
  assert.equal(land(open,{waterDrop:3}),null);
  assert.equal(land(open,{oxygenLevel:0}),null);
  assert.equal(dive(open,{oxygenLevel:0}),undefined);
  for (const [at,block,props] of [
    [below,'stone_slab',{type:'bottom',waterlogged:true}],
    [below,'stone',{}],
    [p(2),'water',{level:2}],
    [offset(pool,0,2,0),'stone',{}],
    [offset(pool,0,2,0),null,{}],
  ]) {
    const w=well();
    w.put(at,block,props);
    if (props.waterlogged) {
      assert.equal(w.terrain.at(at).isWater,true);
      assert.equal(w.terrain.at(at).isWaterVolume,false);
    }
    assert.equal(land(w),null,block);
    assert.equal(dive(w),undefined,block);
  }
  const sealed=well();
  for (const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1]])
    for (const dy of [0,1,2]) sealed.put(offset(pool,dx,dy,dz),'stone');
  assert.equal(land(sealed),null);
  assert.equal(dive(sealed),undefined);
});

test('Wave 2 Red-Green | TerrainView split isNavBlocked vs isWriteFenced and geometric predicates', () => {
  const world = course(({ y }) => y < 64 ? 'stone' : 'air');
  world.put(p(1, 64, 0), 'water');
  world.put(p(2, 64, 0), 'kelp');
  world.put(p(3, 64, 0), 'oak_slab', { type: 'bottom', waterlogged: true });
  world.put(p(4, 64, 0), 'oak_slab', { type: 'top', waterlogged: true });
  world.put(p(5, 64, 0), 'stone');

  const navBlocked = new Set(['5,64,0']);
  const writeFenced = new Set(['1,64,0']);
  const splitTerrain = new TerrainView({ blockAt: world.getBlock }, data, {
    isNavBlocked: (k) => navBlocked.has(k),
    isWriteFenced: (k) => writeFenced.has(k),
  });

  assert.equal(typeof splitTerrain.isNavBlocked, 'function');
  assert.equal(typeof splitTerrain.isWriteFenced, 'function');
  assert.equal(typeof splitTerrain.hasCollisionOcclusion, 'function');

  assert.equal(splitTerrain.isNavBlocked(p(5, 64, 0)), true);
  assert.equal(splitTerrain.isWriteFenced(p(5, 64, 0)), false);
  assert.equal(splitTerrain.isNavBlocked(p(1, 64, 0)), false);
  assert.equal(splitTerrain.isWriteFenced(p(1, 64, 0)), true);
  assert.equal(splitTerrain.at(p(1, 64, 0)).fenced, false);
  assert.equal(splitTerrain.at(p(5, 64, 0)).fenced, true);

  assert.equal(splitTerrain.at(p(1, 64, 0)).isWaterVolume, true);
  assert.equal(splitTerrain.at(p(2, 64, 0)).isWaterVolume, true);
  assert.equal(splitTerrain.at(p(3, 64, 0)).isWaterVolume, false);

  // Bottom slab on top of (3,63,0) occludes +Y face; top slab on top of (4,63,0) does not
  assert.equal(splitTerrain.hasCollisionOcclusion(p(3, 63, 0), { x: 0, y: 1, z: 0 }), true);
  assert.equal(splitTerrain.hasCollisionOcclusion(p(4, 63, 0), { x: 0, y: 1, z: 0 }), false);
  assert.equal(splitTerrain.hasCollisionOcclusion(p(0, 64, 0), { x: 1, y: 0, z: 0 }), false); // water does not occlude

  assert.equal(splitTerrain.breathable(p(0, 65, 0)), true);
  assert.equal(splitTerrain.breathable(p(1, 64, 0)), false);
  assert.equal(splitTerrain.breathable(offset(p(4, 64, 0), 0.5, 0.75, 0.5)), false); // top slab occupies upper region
});

test('Wave 2 Red-Green | isStableWaterExit recognizes safe/recovering open-water surface and findDrowningBreachCandidates handles thick stone ceilings without ascent shadowing', async () => {
  const { isStableWaterExit } = await import('../../dist/body/navigation/locomotion.js');

  // 1. Open-ocean surface with safe oxygen (ox=20) and clear overhead is stable breathable state
  const ocean = course(({ y }) => y <= 64 ? 'water' : 'air');
  const oceanBot = { entity: { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62, onGround: false, velocity: new Vec3(0, 0, 0) }, oxygenLevel: 20 };
  const oceanLoc = new Locomotion({ bot: oceanBot, t: ocean.terrain });
  assert.equal(isStableWaterExit(ocean.terrain, oceanBot.entity, oceanLoc), true);

  // Covered by stone ceiling right above surface -> NOT clear to tread -> false
  ocean.put(p(0, 66, 0), 'stone');
  assert.equal(isStableWaterExit(ocean.terrain, oceanBot.entity, oceanLoc), false);

  // 2. Thick 3-block stone ceiling (y=66, 67, 68 stone) above 3-block deep flooded room (y=63..65 water)
  //    must yield a 1-block ceiling breach at (0,66,0) and ascentOnly must NOT shadow it!
  const cave = course(() => 'stone');
  for (const y of [63, 64, 65]) cave.put(p(0, y, 0), 'water');
  const caveBot = {
    entity: { position: new Vec3(0.5, 63, 0.5), eyeHeight: 1.62, onGround: true, velocity: new Vec3(0, 0, 0) },
    oxygenLevel: 8,
  };
  const cands = findDrowningBreachCandidates(cave.terrain, caveBot.entity.position);
  assert.ok(cands.some((c) => c.kind === 'ceiling' && c.x === 0 && c.y === 66 && c.z === 0),
    'thick stone ceiling 1-block breach must be proposed without requiring open air above y=66');

  const caveLoc = new Locomotion({ bot: caveBot, t: cave.terrain });
  const { air, ascent } = caveLoc.drowningPaths();
  assert.deepEqual(air, []);
  assert.equal(ascent, null, 'ascentOnly must NOT shadow viable 1-block ceiling breach');
});

test('Wave 2 Red-Green | water motion avoids ceiling bonk during swim_horiz under 2-high ceiling and actively sinks during swim_down', async () => {
  const { NavigationEngine } = await import('../../dist/body/navigation/engine.js');
  const { BlockWritePolicy } = await import('../../dist/policy/block-write-policy.js');
  const { PlacementVerifier } = await import('../../dist/body/placement-verifier.js');
  const { EventEmitter } = await import('node:events');

  // Helper building a prismarine-physics simulated water world
  async function runWaterSim(setupWorld, start, target) {
    const world = setupWorld();
    const body = Object.assign(new EventEmitter(), { epoch: 1 });
    const bot = new EventEmitter();
    const controls = Object.fromEntries(['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'].map((k) => [k, false]));
    const physics = Physics(data, { getBlock: world.getBlock });
    const entity = { yaw: 0, pitch: 0, height: 1.8, width: 0.6, eyeHeight: 1.62, onGround: false, effects: {} };
    let ticking = false, ms = 0;
    for (const [name, initial] of [['position', start], ['velocity', p(0, 0, 0)]]) {
      let value = Object.freeze(new Vec3(initial.x, initial.y, initial.z));
      Object.defineProperty(entity, name, {
        get: () => value,
        set: (next) => { assert.ok(ticking, `unauthorized ${name} write`); value = Object.freeze(next); },
      });
    }
    const inputs = [];
    const frames = [];
    Object.assign(bot, {
      entity, entities: {}, version: '1.20.1', registry: data, inventory: { slots: [] }, physics, jumpTicks: 0, jumpQueued: false,
      blockAt: world.getBlock,
      setControlState: (name, on) => { controls[name] = on; inputs.push([ms, name, on]); },
      clearControlStates: () => { for (const name in controls) controls[name] = false; },
      lookAt: (pt) => { const at = entity.position; entity.yaw = Math.atan2(at.x - pt.x, at.z - pt.z); },
    });
    const engine = new NavigationEngine({
      bot, body, terrain: world.terrain, blockPolicy: new BlockWritePolicy(),
      worldProfile: 'local', dimension: () => 'overworld', now: () => ms, rawBlock: world.getBlock,
      sendDig: () => assert.fail('safe water sim sent dig'), verifier: new PlacementVerifier(body),
      sleep: async (duration) => {
        for (let dt = 0; dt < duration; dt += 50) {
          ms += 50; ticking = true;
          try { physics.simulatePlayer(new PlayerState(bot, controls), { getBlock: world.getBlock }).apply(bot); }
          finally { ticking = false; }
          frames.push({ pos: entity.position, vel: entity.velocity, isCollidedVertically: entity.isCollidedVertically, controls: { ...controls } });
          bot.emit('physicsTick');
        }
      },
    });
    const res = await engine.run(Goals.stand(target), { mode: 'safe', allowParkour: false }, { epoch: 1 });
    return { res, frames, inputs, entity };
  }

  // 1. 2-block-high underwater tunnel (y=63..65 water, y=66 stone ceiling) -> swim_horiz must NOT spam jump into y=66 ceiling
  const tunnelRes = await runWaterSim(() => {
    const w = course(({ x, y, z }) => {
      if (z !== 0 || x < 0 || x > 5 || y < 61 || y >= 66) return 'bedrock';
      if (x === 5 && y >= 64) return 'air';
      if (x === 5 && y === 63) return 'stone';
      return 'water';
    });
    return w;
  }, p(0.5, 64, 0.5), p(5, 64, 0.5));
  assert.equal(tunnelRes.res.reached, true, JSON.stringify(tunnelRes.res));
  const jumpFramesInTunnel = tunnelRes.frames.filter((f) => f.pos.x < 4.3 && f.pos.y >= 63.95 && f.controls.jump);
  assert.equal(jumpFramesInTunnel.length, 0, `expected zero ceiling-bonk jump frames at y>=63.95 under y=66 ceiling, got ${jumpFramesInTunnel.length}`);

  // 2. Deep water sink (swim_down from y=64 to y=61) emits active sneak/sink control rather than purely passive waiting
  const sinkRes = await runWaterSim(() => course(({ x, y, z }) => {
    if (z !== 0 || x < 0 || x > 3 || y < 61 || y > 67) return 'bedrock';
    return y <= 64 ? 'water' : 'air';
  }), p(0.5, 64, 0.5), p(2, 61, 0.5));
  assert.equal(sinkRes.res.reached, true, JSON.stringify(sinkRes.res));
  assert.ok(sinkRes.inputs.some(([, k, on]) => k === 'sneak' && on), 'expected active sink control (sneak) during swim_down');
});

test('Wave 2 | quoteDig, computeDigTimeMs, and computeAirMarginMs cover underwater 5x vs 25x, air_supply, seabed preference, geometric hazards, and 1-durability digs', async () => {
  const {
    quoteDig,
    computeDigTimeMs,
    computeAirMarginMs,
    resolveRemainingAirMs,
  } = await import('../../dist/body/world/work-quote.js');

  const ironPickDef = data.itemsByName.iron_pickaxe;
  const stoneDef = data.blocksByName.stone;
  const ironPick = { name: 'iron_pickaxe', itemId: ironPickDef.id, slot: 36, damage: 0, maxDurability: ironPickDef.maxDurability };

  // 1. Dig speed math: dry (400ms), grounded underwater (5x -> 1900ms), floating underwater (25x -> 9400ms), Aqua Affinity (400ms)
  const dryMs = computeDigTimeMs({ block: stoneDef, tool: ironPick, submerged: false, grounded: true });
  const wetGroundedMs = computeDigTimeMs({ block: stoneDef, tool: ironPick, submerged: true, grounded: true });
  const wetFloatMs = computeDigTimeMs({ block: stoneDef, tool: ironPick, submerged: true, grounded: false });
  const wetAquaMs = computeDigTimeMs({
    block: stoneDef,
    tool: ironPick,
    submerged: true,
    grounded: true,
    helmetEffects: [{ name: 'aqua_affinity', lvl: 1 }],
  });
  assert.equal(dryMs, 400);
  assert.equal(wetGroundedMs, 1900);
  assert.equal(wetFloatMs, 9400);
  assert.equal(wetAquaMs, 400);

  // Haste speeds up, Mining Fatigue slows down
  const hasteMs = computeDigTimeMs({ block: stoneDef, tool: ironPick, submerged: true, grounded: true, effects: { haste: 2 } });
  const fatigueMs = computeDigTimeMs({ block: stoneDef, tool: ironPick, submerged: true, grounded: true, effects: { mining_fatigue: 1 } });
  assert.ok(hasteMs < wetGroundedMs);
  assert.ok(fatigueMs > wetGroundedMs);

  // 2. air_supply ticks (20 ticks/s) take precedence over fallback oxygenLevel * 15
  assert.equal(resolveRemainingAirMs({ airSupply: 100, oxygenLevel: 2 }), 5000);
  assert.equal(resolveRemainingAirMs({ airSupply: null, oxygenLevel: 10 }), 7500);
  assert.equal(computeAirMarginMs({ airSupply: 100, approachMs: 500, expectedMs: 1900, receiptTailMs: 200, timeToNearestAirMs: 900 }), 1500);

  // 3. Seabed stance preference when floating above seabed vs floating underwater admission when airMarginMs > 0
  const seabedPool = course(({ x, y, z }) => {
    if (y <= 61) return 'stone';
    if (y >= 62 && y <= 65 && Math.abs(x) <= 3 && Math.abs(z) <= 2) return 'water';
    return 'air';
  });
  seabedPool.put(p(2, 62, 0), 'stone');
  const floatAboveBed = { feet: new Vec3(0.5, 64, 0.5), onGround: false, eyeHeight: 1.62, airSupply: 200 };
  const bedQuote = quoteDig(seabedPool.terrain, floatAboveBed, p(2, 62, 0), { items: [ironPick], held: ironPick });
  assert.equal(bedQuote.ok, true);
  assert.equal(bedQuote.stance.grounded, true, 'must prefer reachable seabed stance instead of floating 25x penalty');
  assert.equal(bedQuote.needsSettle, true);
  assert.equal(bedQuote.expectedMs, 1900);

  // Deep water without reachable seabed: floats when airMarginMs > 0, rejects insufficient_air when airMarginMs <= 0
  const deepWater = course(({ x, y, z }) => {
    if (y <= 45) return 'stone';
    if (x === 2 && y === 64 && z === 0) return 'stone';
    if (y <= 65) return 'water';
    return 'air';
  });
  const okFloat = quoteDig(
    deepWater.terrain,
    { feet: new Vec3(0.5, 64, 0.5), onGround: false, eyeHeight: 1.62, airSupply: 300 },
    p(2, 64, 0),
    { items: [ironPick], held: ironPick },
  );
  assert.equal(okFloat.ok, true, 'must admit floating underwater dig when airMarginMs > 0');
  assert.equal(okFloat.stance.grounded, false);
  assert.ok(okFloat.airMarginMs > 0);

  const lowAirFloat = quoteDig(
    deepWater.terrain,
    { feet: new Vec3(0.5, 64, 0.5), onGround: false, eyeHeight: 1.62, airSupply: 40 },
    p(2, 64, 0),
    { items: [ironPick], held: ironPick },
  );
  assert.equal(lowAirFloat.ok, false);
  assert.equal(lowAirFloat.reason, 'insufficient_air');
  assert.ok(lowAirFloat.airMarginMs <= 0);

  // 4. Geometric sand/gravel/water hazards vs hard rejections (lava, unknown support, policy)
  const geoWorld = course(({ y }) => y < 64 ? 'stone' : 'air');
  geoWorld.put(p(2, 64, 0), 'stone');
  geoWorld.put(p(2, 63, 0), 'air'); // drains downward at x=2 so water at (3,64,0) does not flood bot/corridor
  geoWorld.put(p(2, 62, 0), 'air');
  geoWorld.put(p(3, 64, 0), 'water');
  geoWorld.put(p(2, 65, 0), 'sand'); // above target, bot stands at (0,64,0), corridor avoids column x=2
  const safeGeo = quoteDig(
    geoWorld.terrain,
    { feet: new Vec3(0.5, 64, 0.5), onGround: true, eyeHeight: 1.62 },
    p(2, 64, 0),
    { items: [ironPick], held: ironPick },
    { allowWater: false, escapeCorridor: [p(0, 64, 0), p(1, 64, 0)] },
  );
  assert.equal(safeGeo.ok, true, 'adjacent water/sand draining away from bot/corridor must be allowed');

  // If water spreads across solid floor into escapeCorridor, quoteDig rejects water_hazard
  geoWorld.put(p(2, 63, 0), 'stone');
  geoWorld.put(p(2, 65, 0), 'air');
  const spreadingWater = quoteDig(
    geoWorld.terrain,
    { feet: new Vec3(0.5, 64, 0.5), onGround: true, eyeHeight: 1.62 },
    p(2, 64, 0),
    { items: [ironPick], held: ironPick },
    { allowWater: false, escapeCorridor: [p(0, 64, 0), p(1, 64, 0)] },
  );
  assert.equal(spreadingWater.ok, false);
  assert.equal(spreadingWater.reason, 'water_hazard');

  geoWorld.put(p(3, 64, 0), 'air');
  geoWorld.put(p(2, 65, 0), 'sand');
  const hazardCorridor = quoteDig(
    geoWorld.terrain,
    { feet: new Vec3(0.5, 64, 0.5), onGround: true, eyeHeight: 1.62 },
    p(2, 64, 0),
    { items: [ironPick], held: ironPick },
    { allowWater: false, escapeCorridor: [p(2, 64, 0)] },
  );
  assert.equal(hazardCorridor.ok, false);
  assert.equal(hazardCorridor.reason, 'falling_hazard');

  // Hard rejections: lava neighbor, unknown support, protected cell
  geoWorld.put(p(2, 65, 0), 'air');
  geoWorld.put(p(3, 64, 0), 'lava');
  const lavaReject = quoteDig(geoWorld.terrain, { feet: new Vec3(0.5, 64, 0.5), onGround: true }, p(2, 64, 0), { items: [ironPick], held: ironPick });
  assert.equal(lavaReject.ok, false);
  assert.equal(lavaReject.reason, 'lava_hazard');

  geoWorld.put(p(3, 64, 0), 'air');
  const policyReject = quoteDig(
    geoWorld.terrain,
    { feet: new Vec3(0.5, 64, 0.5), onGround: true },
    p(2, 64, 0),
    { items: [ironPick], held: ironPick },
    { isProtectedCell: (pos) => pos.x === 2 && pos.y === 64 && pos.z === 0 },
  );
  assert.equal(policyReject.ok, false);
  assert.equal(policyReject.reason, 'policy_denied');

  geoWorld.put(p(0, 63, 0), null); // unloaded support
  const unknownSupport = quoteDig(geoWorld.terrain, { feet: new Vec3(0.5, 64, 0.5), onGround: true }, p(2, 64, 0), { items: [ironPick], held: ironPick });
  assert.equal(unknownSupport.ok, false);
  assert.equal(unknownSupport.reason, 'unknown_support');

  // 5. 1-durability tool admitted by default for direct quoteDig single dig
  const oneDurabilityPick = { ...ironPick, damage: ironPickDef.maxDurability - 1 };
  geoWorld.put(p(0, 63, 0), 'stone');
  const finalDig = quoteDig(geoWorld.terrain, { feet: new Vec3(0.5, 64, 0.5), onGround: true }, p(2, 64, 0), { items: [oneDurabilityPick], held: oneDurabilityPick });
  assert.equal(finalDig.ok, true);
  assert.equal(finalDig.tool?.name, 'iron_pickaxe');
});

test('Wave 2 | planBreathEscape unifies >16m time-sliced search, ranks a>b>c>d, includes 2-stage postBreakVerification, never shadows breaches with ascentOnly, and handles airSupply <= 0 & safeOnly', async () => {
  const { planBreathEscape } = await import('../../dist/body/reflex/breath-plan.js');
  const ironPickDef = data.itemsByName.iron_pickaxe;
  const ironPick = { name: 'iron_pickaxe', itemId: ironPickDef.id, slot: 36, damage: 0, maxDurability: ironPickDef.maxDurability };

  // 1. >16-block underwater tunnel (22m) reaching dry cave_exit within 20ms time slice
  const tunnel = course(({ x, y, z }) => {
    if (z === 0 && x >= 0 && x <= 21 && (y === 64 || y === 65)) return 'water';
    if (z === 0 && x >= 22 && x <= 24 && (y === 64 || y === 65)) return 'air';
    return 'stone';
  });
  const tunnelPlan = planBreathEscape(tunnel.terrain, {
    feet: new Vec3(0.5, 64, 0.5),
    onGround: true,
    airSupply: 300,
  }, { items: [ironPick], timeBudgetMs: 20 });
  assert.equal(tunnelPlan.best?.category, 'cave_exit');
  assert.equal(tunnelPlan.best?.pos.x, 22);
  assert.equal(tunnelPlan.ascentOnly, null);
  assert.ok(tunnelPlan.stats.elapsedMs <= 50);

  // 2. Ranking order (a) cave_exit > (b) dry_shore / shallow_seabed > (c) open_water_surface > (d) breach
  const rankedWorld = course(() => 'stone');
  rankedWorld.put(p(0, 63, 0), 'water');
  rankedWorld.put(p(0, 64, 0), 'water');
  rankedWorld.put(p(0, 65, 0), 'water'); // bot submerged at (0,64,0) under roof (0,66,0)='stone'
  // (a) Horizontal cave_exit at (0,64,1)
  rankedWorld.put(p(0, 64, 1), 'air');
  rankedWorld.put(p(0, 65, 1), 'air');
  // (b) Adjacent elevated dry_shore at (1,65,0)
  rankedWorld.put(p(1, 65, 0), 'air');
  rankedWorld.put(p(1, 66, 0), 'air');
  // (c) Adjacent deep open-sky water at (-1,64,0)
  rankedWorld.put(p(-1, 62, 0), 'water');
  rankedWorld.put(p(-1, 63, 0), 'water');
  rankedWorld.put(p(-1, 64, 0), 'water');
  rankedWorld.put(p(-1, 65, 0), 'air');
  rankedWorld.put(p(-1, 66, 0), 'air');
  rankedWorld.put(p(-1, 67, 0), 'air');
  const rankPlan = planBreathEscape(rankedWorld.terrain, {
    feet: new Vec3(0.5, 64, 0.5),
    onGround: false,
    airSupply: 200,
  }, { items: [ironPick] });
  const catIdx = (cat) => rankPlan.candidates.findIndex((c) => c.category === cat);
  assert.ok(catIdx('cave_exit') !== -1 && catIdx('dry_shore') !== -1 && catIdx('open_water_surface') !== -1);
  assert.ok(catIdx('cave_exit') < catIdx('dry_shore'), 'cave_exit must outrank dry_shore');
  assert.ok(catIdx('dry_shore') < catIdx('open_water_surface'), 'dry_shore must outrank open_water_surface');

  // 3. Thick stone ceiling breach carries 2-stage postBreakVerification and disables ascentOnly;
  //    airSupply <= 0 still proposes minimum-damage breach; safeOnly/halted forbids edits.
  const cave = course(() => 'stone');
  for (const y of [63, 64, 65]) cave.put(p(0, y, 0), 'water');
  const cavePlan = planBreathEscape(cave.terrain, {
    feet: new Vec3(0.5, 63, 0.5),
    onGround: true,
    airSupply: 120,
  }, { items: [ironPick], held: ironPick });
  assert.equal(cavePlan.best?.category, 'breach_ceiling');
  assert.deepEqual(cavePlan.best?.targetPos, { x: 0, y: 66, z: 0 });
  assert.equal(cavePlan.ascentOnly, null);
  assert.deepEqual(cavePlan.best?.postBreakVerification?.stages, [
    'block_change_confirmed',
    'eye_breathable_or_oxygen_rising',
  ]);

  const zeroAirPlan = planBreathEscape(cave.terrain, {
    feet: new Vec3(0.5, 63, 0.5),
    onGround: true,
    airSupply: 0,
    oxygenLevel: 0,
  }, { items: [ironPick], held: ironPick });
  assert.equal(zeroAirPlan.hazard, 'drowning');
  assert.equal(zeroAirPlan.best?.category, 'breach_ceiling', 'airSupply <= 0 must still return feasible minimum-damage escape');

  const safePlan = planBreathEscape(cave.terrain, {
    feet: new Vec3(0.5, 63, 0.5),
    onGround: true,
    airSupply: 120,
  }, { items: [ironPick], safeOnly: true });
  assert.equal(safePlan.candidates.some((c) => c.requiresDig), false);
  const haltedPlan = planBreathEscape(cave.terrain, {
    feet: new Vec3(0.5, 63, 0.5),
    onGround: true,
    airSupply: 120,
  }, { items: [ironPick], stopLatch: { halted: true } });
  assert.equal(haltedPlan.candidates.some((c) => c.requiresDig), false);
});

test('a slow supported step can stop 0.04 blocks past the lip; sprint and knockback cannot',()=>{
  const {terrain}=course(({x,y})=>x<=0 && y<64?'stone':'air');
  const from=p(.8,64,.5), to=p(1.04,64,.5);
  const step=opts=>verifyNavigationStep({from,to,terrain,maxDropDown:0,...opts});
  assert.deepEqual(step({velocity:p(.01,0,0)}),{pos:to,jump:false});
  assert.equal(step({velocity:p(.2,0,0)}),null);
  assert.equal(step({kind:'knockback'}),null);
  assert.equal(step({kind:'sprint'}),null);
  assert.equal(step({to:p(1.3,64,.5)}),null);
});

test('level lowering needs one solid landing block and a traversable neighboring exit',()=>{
  for (const [floor,outlet,maxDrop,allowed] of [['bedrock',true,1,true],['air',true,3,false],
    [null,true,3,false],['lava',true,3,false],['bedrock',false,3,false],['bedrock',true,0,false]]) {
    const {terrain,put}=course(()=> 'bedrock');
    put(p(0,64),'air');put(p(0,65),'air');put(p(0,63),'dirt');put(p(0,62),floor);
    if (outlet) { put(p(1,63),'air');put(p(1,64),'air'); }
    const goal=Goals.level({y:63}), spec=routeSpec({mode:'wilderness',maxBreak:2,maxPlace:0,maxDropDown:maxDrop});
    const moves=new NavigationMovements({terrain,spec,goal,miningCost:()=>300,hasTool:()=>true,
      blockPolicy:{canEditForNavigation:()=>({allowed:true})}});
    const edge=[...moves.neighbors(startMove({...p(0),medium:'ground'},2,0))].find(e=>e?.primitive==='LowerShaft');
    assert.equal(Boolean(edge),allowed,JSON.stringify({floor,outlet,maxDrop}));
    if (edge) {
      assert.deepEqual(edge.toBreak,[p(0,63)]);
      assert.deepEqual(edge.cutWitness,p(0,62));
      assert.deepEqual(edge.outlet,p(1,63));
    }
  }
});

test('the trip wall deadline expires as move_timeout after movement input',async()=>{
  const world=course(({y})=>y<64?'stone':'air');
  const sim=await practice(world,p(.5,64,.5));
  const result=await sim.run(p(8),{}, {timeoutMs:50});
  assert.equal(result.reason,'move_timeout');
  assert.equal(result.reached,false);
  assert.equal(result.dispatched,true);
  assert.equal(result.timing.totalMs,50);
  assert.equal(result.timing.firstInputMs,0);
  assert.equal(result.timing.execMs,50);
  assert.equal(result.timing.searchMs,0);
});
