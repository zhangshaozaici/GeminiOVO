import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createRequire } from 'node:module';
import { createDig763Plugin, createGuardedPhysicsPlugin, createMineflayerDriver, Locomotion, MineflayerAdapter } from '../../dist/body/index.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { Vec3 } from 'vec3';
import { BlockWritePolicy } from '../../dist/policy/index.js';
import { ActionArbiter } from '../../dist/daemon/action-arbiter.js';
import { OwnerChatController } from '../../dist/daemon/owner-chat.js';
import { verifyPlacement } from '../../dist/body/placement-verifier.js';
import { createMutationRecord } from '../../dist/body/action-txn.js';
import { WorldGeometry } from '../../dist/body/navigation/index.js';
import { compilePlacementSpec } from '../../dist/body/world/placement-spec.js';
import { validateCapabilityArgs } from '../../dist/contracts/index.js';
import { AutonomyStack, StopLatch } from '../../dist/body/autonomy-stack.js';

const profile={ name:'local',host:'127.0.0.1',port:'auto-lan',version:'1.20.1',username:'GeminiOVO',auth:'offline' };
const endpoint={host:'127.0.0.1',port:43210};
const turn=()=>new Promise(resolve=>setImmediate(resolve));
const key=p=>[p.x,p.y,p.z].map(Math.floor).join(',');
class Point {
  constructor(x,y,z) { Object.assign(this,{x,y,z}); }
  offset(x,y,z) { return new Point(this.x+x,this.y+y,this.z+z); }
  distanceTo(p) { return Math.hypot(this.x-p.x,this.y-p.y,this.z-p.z); }
  minus(p) { return this.offset(-p.x,-p.y,-p.z); }
  dot(p) { return this.x*p.x+this.y*p.y+this.z*p.z; }
}
const pos=(x,y,z)=>new Point(x,y,z);
const names=['air','stone','oak_planks','grass','poppy','cave_air','void_air','water','flowing_water','lava',
  'flowing_lava','fire','soul_fire','oak_log','coal_ore','coal','wooden_pickaxe','crafting_table','stick','iron_ore','iron_pickaxe',
  'furnace','raw_iron','iron_ingot','cooked_beef','iron_helmet','stone_sword','zombie','cobblestone',
  'iron_chestplate','iron_leggings','iron_boots','shield','glass','lever',
  'rotten_flesh','gold_ingot','snow','iron_shovel','oak_door','deepslate','chest','cobweb','spruce_log','spruce_planks','water_bucket','bucket','bamboo','crimson_planks',
  'honey_bottle','honey_block','glass_bottle','oak_stairs','stone_slab'];
const id=name=>names.indexOf(name);
const stack=(name,count)=>({ present:true,itemId:id(name),itemCount:count });
const slot=(bot,i,item,windowId=0)=>bot._client.emit('set_slot',{windowId,slot:i,item});
const blockPacket=(bot,location,name)=>bot._client.emit('block_change',{location,type:id(name)});
const absent=Object.freeze({present:false});
const contents=(bot,entries={},windowId=0,size=46,carriedItem=absent)=>{
  const items=Array.from({length:size},(_,i)=>entries[i] ?? {present:false});
  bot._client.emit('window_items',{windowId,items,carriedItem});
};
const inboundList=(bot,entries,windowId=0,size=46,carriedItem=absent)=>{
  const items=Array.from({length:size},(_,i)=>entries[i] ?? absent);
  bot._client.emit('window_items',{windowId,items,carriedItem});
};
const fullPlayerSlots=(entries={})=>Object.assign(
  Object.fromEntries(Array.from({length:36},(_,i)=>[i+9,stack('stone',64)])),entries);
const inventoryFullNotSent=err=>err?.details?.reason==='inventory_full' && err.details.dispatch==='notSent' &&
  err.details.wholeCallNotSent===true;
function fixtureBot() {
  const bot=new EventEmitter(), entities={}, cells=new Map(), goals=[], keys=new Set(), writes=[];
  let facing;
  const defs=names.map((name,id)=>({id,name,diggable:true}));
  defs[id('coal_ore')].harvestTools={[id('wooden_pickaxe')]:true,[id('iron_pickaxe')]:true};
  defs[id('iron_ore')].harvestTools={[id('iron_pickaxe')]:true};
  defs[id('snow')].harvestTools={[id('iron_shovel')]:true};
  defs[id('cobweb')].harvestTools={[id('stone_sword')]:true};
  const byName=Object.fromEntries(defs.map(d=>[d.name,d]));
  Object.assign(bot,{
    _client:new EventEmitter(),registry:{blocksByStateId:defs,blocksByName:byName,items:defs,itemsByName:byName},
    username:'GeminiOVO',players:{Alice:{uuid:'a-uuid'}},game:{dimension:'overworld'},
    entity:{position:pos(.5,64,.5),yaw:0,pitch:0,height:1.8,width:.6,eyeHeight:1.62,effects:{}},entities,
    food:20,health:20,cells,goals,keys,writes,
    inventory:{slots:Array(46).fill(null),emptySlotCount:()=>35},
    pathfinder:{
      movements:{blocksToAvoid:new Set(),interactableBlocks:new Set(['crafting_table'])},
      setMovements(m){this.movements=m;},
      setGoal(g){goals.push(g);},
      async goto(g){goals.push(g); bot.entity.position=pos(g.x+.5,g.y,g.z+.5);},
    },
    blockAt(p){
      const k=key(p), name=cells.has(k)?cells.get(k):p.y<64?'stone':'air';
      if (name===null) return null;
      return { name,type:id(name),stateId:id(name),position:p,boundingBox:['stone','oak_log','coal_ore','iron_ore','oak_planks','crafting_table','furnace','deepslate','chest','oak_door'].includes(name)?'block':'empty' };
    },
    findBlocks({matching,count,maxDistance}){
      return [...cells].filter(([,name])=>id(name)===matching).map(([k])=>pos(...k.split(',').map(Number)))
        .filter(p=>p.distanceTo(bot.entity.position)<=maxDistance).slice(0,count);
    },
    equip(item){bot.heldItem=item;}, lookAt(p){facing=p;},canSeeBlock:()=>true,canDigBlock:()=>true,
    setControlState(k,on){
      if (on) keys.add(k); else keys.delete(k);
      if (k==='forward' && on && facing && !bot.freezeMovement) {
        const p=bot.entity.position, dx=facing.x-p.x,dz=facing.z-p.z,d=Math.hypot(dx,dz);
        if(d) bot.entity.position=p.offset(dx*Math.min(.45/d,1),0,dz*Math.min(.45/d,1));
      }
    },
    clearControlStates(){keys.clear();},stopDigging(){},end(){bot.ended=true;},
  });
  bot._client.write=(type,data)=>writes.push({type,data});
  return bot;
}
function context(epoch=1) {
  const c=new AbortController();
  return {epoch,signal:c.signal,guard:()=>c.signal.throwIfAborted(),cancel:()=>c.abort()};
}
function make(t,options={}) {
  const bot=fixtureBot();
  const d=createMineflayerDriver(profile,{resolveEndpoint:async()=>endpoint,createBotImpl:()=>bot,loadPathfinder(){},...options});
  t.after(()=>d.disconnect());
  return {bot,d};
}
async function ready(t,options) {
  const f=make(t,options); await f.d.connect(1); contents(f.bot); f.bot.emit('spawn'); await f.d.waitForSpawn(1); return f;
}
function localItem(bot,name,count,slot=36) {
  const i={name,count,slot,type:id(name)}; bot.inventory.slots[slot]=i; return i;
}
function armFixture(bot,at=36) {
  const type=bot.registry.itemsByName.stone_sword.id;
  const item=bot.inventory.slots[at]={name:'stone_sword',type,slot:at,count:1};
  if (at===36) bot.heldItem=item;
  slot(bot,at,{present:true,itemId:type,itemCount:1});
}

test('fake body confirms multi-cell oak_door placement with protocol slot and state receipts',async()=>{
  const b=new FakeBodyAdapter({inventorySlots:{12:{name:'oak_door',count:1}},position:{x:.5,y:64,z:.5}});
  await b.connect('local',1);
  const ctx=context();
  const at={x:1,y:64,z:0}, spec=compilePlacementSpec(b.terrain(),{pos:at,block:'oak_door',props:{facing:'east'}});
  const receipts=[], inventory=b.slotSnapshot().inventorySeq;
  b.on('serverBlock',e=>receipts.push(e));
  const done=await verifyPlacement(b,b.verifier,{epoch:1,pos:at,block:spec.block,placementSpec:spec,footprint:spec.footprint},
    ctx,{footprint:spec.footprint,prepareInput:()=>undefined});
  assert.equal(done.confirmed,true);assert.equal(b.authoritativeCount(spec.block),0);
  assert.equal(b.slotSnapshot().inventorySeq,inventory+1);
  assert.deepEqual(receipts.map(r=>[key(r.pos),r.properties.half,r.properties.facing]),[
    [key(at),'lower','east'],[key({x:1,y:65,z:0}),'upper','east'],
  ]);
  for (const [i,receipt] of receipts.entries()) assert.ok(spec.footprint[i].allowedStateIds.includes(receipt.stateId));
  assert.ok(receipts.every(receipt=>receipt.dimension==='overworld' && receipt.epoch===1));
});

test('first input timing ignores refused and already-satisfied writes, then records an accepted look before completion',async t=>{
  const {bot,d}=await ready(t), events=[], done=Promise.withResolvers();
  const ctx={...context(),markFirstInput:()=>events.push('mark')};
  const target=pos(1,64,0);
  inboundList(bot,{});
  assert.equal((await d.v5Use({via:'held',held:'cooked_beef'},ctx)).reason,'held_item_mismatch');
  assert.equal((await d.v5Use({via:'block',aim:{pos:target},want:{window:true}},ctx)).reason,'out_of_reach');
  bot.clickWindow=()=>{};
  assert.equal((await d.v5Drop({item:'coal',count:1},ctx)).reason,'missing_item');
  await assert.rejects(d.attackEntity({target:'player'},ctx),{code:'POLICY_DENIED'});
  assert.deepEqual(await d.digAt(target,ctx,()=>{}),{
    status:'blocked',pos:{x:1,y:64,z:0},block:'air',dug:false,broken:false,obtained:0,effects:'confirmed',dispatch:'notSent',reason:'air',playerPos:{x:0.5,y:64,z:0.5},
  });
  bot.lookAt=()=>{throw new Error('look refused');};
  await assert.rejects(d.lookAt(target,ctx),/look refused/);
  assert.deepEqual(events,[]);
  bot.lookAt=()=>{events.push('look');return done.promise;};
  const looking=d.lookAt(target,ctx);
  await turn();
  try {assert.deepEqual(events,['look','mark']);} finally {done.resolve();await looking;}
  await d.stopControls();
  assert.deepEqual(events,['look','mark']);
});

test('stationary equip, eating, inventory throw and hand craft each mark their first input',async t=>{
  const {bot,d}=await ready(t), marks=[];
  let action;
  const ctx={...context(),deadline:Date.now()+5000,markFirstInput:()=>marks.push(action)};
  inboundList(bot,{36:stack('cooked_beef',2),14:stack('coal',1),15:stack('oak_log',1)});
  localItem(bot,'cooked_beef',2);
  bot.equip=item=>{action='equip';bot.heldItem=item;};
  await d.equipItem({item:'cooked_beef',destination:'hand'},ctx);
  bot.food=14;bot.activateItem=()=>{action='eat';bot.food=18;slot(bot,36,stack('cooked_beef',1));bot.emit('health');};
  await d.v5Use({via:'held',gesture:'hold',holdMs:100,held:'cooked_beef'},ctx);
  localItem(bot,'coal',1,14);
  bot.registry.supportFeature=()=>8;
  bot.clickWindow=k=>{
    action='throw';
    bot.inventory.slots[k]=null;
    slot(bot,k,absent);
    const e=bot.entities[81]={id:81,name:'item',metadata:{8:1},position:pos(.5,65,.5),getDroppedItem:()=>({name:'coal',count:1})};
    bot.emit('entitySpawn',e);
  };
  await d.v5Drop({slot:14,item:'coal',count:1},ctx);
  bot.recipesFor=()=>[{result:{count:4},delta:[{id:id('oak_log'),count:-1}]}];
  localItem(bot,'oak_log',1,15);
  bot._syncWindow=()=>{};
  bot.craft=()=>{action='craft';bot.inventory.slots[1]={name:'oak_log'};slot(bot,16,stack('oak_planks',4));};
  await d.craft({item:'oak_planks',count:1,useTable:false},ctx);
  assert.equal(bot.writes.filter(w=>w.type==='close_window').length,1); // unmarked post-craft cleanup
  assert.deepEqual(marks,['equip','eat','throw','craft']);
});

test('dirty hand-craft grid marks an accepted reset before inventory sync, never a declined reset',async t=>{
  for(const accepted of [true,false]){
    const {bot,d}=await ready(t), ctx=context(), sync=Promise.withResolvers(), release=Promise.withResolvers();
    let marks=0;
    ctx.markFirstInput=()=>marks++;
    bot.inventory.selectedItem={name:'oak_log'};
    if(!accepted)bot.currentWindow={id:9}; // window-0 close must be declined by the packet gate
    bot.recipesFor=()=>[{result:{count:4},delta:[{id:id('oak_log'),count:-1}]}];
    slot(bot,36,stack('oak_log',1));
    bot.craft=()=>assert.fail('craft dispatched after cancellation');
    bot._syncWindow=()=>{sync.resolve();return release.promise;};
    const stopped=assert.rejects(d.craft({item:'oak_planks',count:1,useTable:false},ctx),{code:'INTERRUPTED'});
    await sync.promise;
    try {
      assert.equal(bot.writes.filter(w=>w.type==='close_window').length,Number(accepted));
      assert.equal(marks,Number(accepted));
    } finally {ctx.cancel();release.resolve();await stopped;}
    assert.equal(marks,Number(accepted));
  }
});

test('idle gaze tracks moving off-axis players within 12m, yields to pickup and threats, and cools down in 2s',async t=>{
  t.mock.timers.enable({apis:['Date'],now:10000});
  const {bot,body,d}=await readyAdapter(t), seen=[];
  bot.entity.id=1;bot.registry.supportFeature=()=>8;
  const alex=bot.entities[12]={id:12,uuid:'alex',username:'Alex_2',name:'player',type:'player',
    position:pos(3.1,64,.5),eyeHeight:1.62};
  const spawn=(n=1,entityId=80)=>{
    const e=bot.entities[entityId]={id:entityId,name:'item',metadata:{8:1},position:pos(2.5,64,.5),
      getDroppedItem:()=>({name:'iron_ingot',count:n})};
    bot.emit('entitySpawn',e);return e;
  };
  body.on('reflex',e=>seen.push(e));
  const tick=(ms=0)=>{t.mock.timers.tick(ms);bot.emit('physicsTick');};
  tick();alex.position=pos(9.5,64,.5);tick(250);assert.equal(seen.length,0);
  tick(100);assert.deepEqual([seen.at(-1).id,seen.at(-1).silent],['mc.look',true]);
  spawn();tick(50);assert.equal(seen.at(-1).id,'mc.move');delete bot.entities[80];
  tick(1000);assert.equal(seen.length,2);
  tick(1000);assert.equal(seen.at(-1).id,'mc.look');
  bot.entity.yaw=-Math.PI/2;
  for(let i=0;i<6;i++)tick(1000);
  assert.equal(seen.length,3);
  armFixture(bot);
  bot.entity.yaw=0;bot.entities[20]={id:20,name:'zombie',type:'hostile',position:pos(8,64,0)};
  tick(1000);assert.equal(seen.length,4);assert.equal(seen.at(-1).id,'mc.attack');
  delete bot.entities[20];d.setStopGeneration(1,Date.now());
  tick(1000);assert.equal(seen.length,4);
});

test('LAN resolution is lazy, cancellable, and a late endpoint cannot create a bot',async t=>{
  let signal,created=0;
  const found=Promise.withResolvers();
  const {d}=make(t,{resolveEndpoint:(p,options)=>{assert.equal(p,profile); signal=options.signal; return found.promise;},
    createBotImpl:()=>{created++; return fixtureBot();}});
  assert.equal(signal,undefined);
  const login=d.connect(1), canceled=assert.rejects(login,{code:'INTERRUPTED'});
  await d.disconnect(); assert.equal(signal.aborted,true);
  found.resolve(endpoint); await canceled; assert.equal(created,0);
});
test('spawn is replayable but requires entity, loaded feet and inventory; late old-bot packets are fenced',async t=>{
  let created,options;
  const {d}=make(t,{createBotImpl:opts=>{options=opts; return created=fixtureBot();}});
  await d.connect(1); const bot=created;
  assert.deepEqual(options,{...endpoint,auth:'offline',version:'1.20.1',username:'GeminiOVO',hideErrors:true});
  bot.cells.set('0,64,0',null);
  bot.emit('spawn'); const waiting=d.waitForSpawn(1); assert.equal(waiting,d.waitForSpawn(1));
  let done=false; waiting.then(()=>{done=true;});
  const entity=bot.entity; bot.entity=null; contents(bot); await turn(); assert.equal(done,false);
  bot.entity=entity; contents(bot); await turn(); assert.equal(done,false);
  bot.cells.delete('0,64,0'); await waiting; assert.equal(done,true);
  assert.equal(await d.waitForSpawn(1),undefined);
  await d.disconnect(); await d.connect(2);
  const events=[]; d.on('chat',e=>events.push(e)); d.on('lifecycle',e=>events.push(e));
  bot.emit('chat','Alice','old'); slot(bot,36,stack('oak_planks',5)); bot.emit('end'); bot.emit('error',Error('late'));
  assert.deepEqual(events,[]); assert.equal(d.authoritativeCount('oak_planks'),0);
  created.emit('spawn'); contents(created); await d.waitForSpawn(2);
  await assert.rejects(d.waitForSpawn(1),{code:'EPOCH_STALE'});
});
test('spawn fallback never promotes prediction to inventory evidence; terminal signals end waits',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval']});
  const {bot,d}=make(t); await d.connect(1);
  localItem(bot,'coal',32); bot.emit('spawn');
  let done=false; const wait=d.waitForSpawn(1).then(()=>{done=true;});
  t.mock.timers.tick(400); await Promise.resolve(); assert.equal(done,false);
  t.mock.timers.tick(200); await wait; assert.equal(d.authoritativeCount('coal'),0);
  for (const type of ['end','kicked','error','timeout','cancel']) {
    const {bot,d}=make(t); await d.connect(1);
    const failure=assert.rejects(d.waitForSpawn(1),{code:type==='timeout'?'TIMEOUT':type==='cancel'?'INTERRUPTED':'NOT_CONNECTED'});
    if (type==='timeout') t.mock.timers.tick(15000);
    else if (type==='cancel') await d.disconnect();
    else bot.emit(type,Error(type));
    await failure;
  }
});
test('chat carries player UUID only, health alerts are throttled, dimension changes invalidate spawn',async t=>{
  const {bot,d}=await ready(t),chat=[],noise=[],changes=[];
  d.on('chat',e=>chat.push(e)); d.on('environment',e=>noise.push(e.type));
  d.on('lifecycle',e=>{changes.push(e.type);d.setEpoch(e.epoch+1);});
  bot.emit('message','<Alice> forged'); bot.emit('chat',bot.username,'echo');
  bot.emit('chat','Alice','hi'); bot.emit('chat','Bob','hello');
  assert.deepEqual(chat,[{epoch:1,name:'Alice',uuid:'a-uuid',text:'hi'},{epoch:1,name:'Bob',uuid:null,text:'hello'}]);
  bot.health=12; bot.food=14; bot.emit('health'); bot.emit('health');
  assert.deepEqual(noise,['low_food','low_health']); assert.deepEqual(bot.writes,[]);
  bot.game.dimension='the_nether'; bot.emit('respawn');
  let readyAgain=false; const gate=d.waitForSpawn(2).then(()=>{readyAgain=true;});
  contents(bot); await turn(); assert.equal(readyAgain,false);
  bot.emit('spawn'); await gate; assert.deepEqual(changes,['dimension']);
});
test('a system or profileless message matching Mineflayer’s legacy chat pattern is not player chat',async t=>{
  const {bot,d}=await ready(t), received=[];
  d.on('chat',event=>received.push(event));
  for (const [position,sender] of [['system',null],['game_info',null],['chat',undefined],['chat','wrong-uuid'],['chat','a-uuid']]) {
    const json={text:'<Alice> hello'};
    bot.emit('message',json,position,sender);
    bot.emit('chat','Alice','hello',null,json);
  }
  assert.deepEqual(received,[{epoch:1,name:'Alice',uuid:'a-uuid',text:'hello'}]);
});
test('the delayed inventory resync must finish before the real bot becomes ready',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval']});
  const {bot,d}=make(t), sync=Promise.withResolvers();
  let requests=0,spawned=false;
  bot._syncWindow=()=>{ requests++; return sync.promise; };
  await d.connect(1); bot.emit('spawn');
  const wait=d.waitForSpawn(1).then(()=>{spawned=true;});
  t.mock.timers.tick(600); await Promise.resolve();
  assert.equal(requests,1); assert.equal(spawned,false);
  contents(bot,{36:stack('oak_planks',5)}); sync.resolve(); await wait;
  assert.equal(d.authoritativeCount('oak_planks'),5);
});
test('only inbound block packets confirm; 763 signed sections and local X/Z/Y are decoded separately',async t=>{
  const {bot,d}=await ready(t), events=[];
  d.on('serverBlock',e=>events.push(e));
  const p={x:-1,y:-30,z:11};
  bot.emit('blockUpdate',p,'oak_planks'); d.blockAt(p); assert.deepEqual(events,[]);
  for (const name of ['grass','poppy','cave_air','void_air','flowing_lava','flowing_water']) {
    bot._client.emit('block_change',{location:p,type:id(name)});
  }
  assert.deepEqual(events.map(e=>e.state),['grass','poppy','air','air','lava','water']);
  assert.equal(events[2].rawName,'cave_air'); assert.equal(events[2].stateId,id('cave_air'));
  const record=(name,x,y,z)=>(BigInt(id(name))<<12n)|(BigInt(x)<<8n)|(BigInt(z)<<4n)|BigInt(y);
  bot._client.emit('multi_block_change',{chunkCoordinates:{x:-2,y:-4,z:-6},records:[
    Number(record('oak_planks',15,1,3)),record('grass',2,11,8)]});
  assert.deepEqual(events.slice(-2),[{epoch:1,dimension:'overworld',pos:{x:-17,y:-63,z:-93},state:'oak_planks',stateId:id('oak_planks'),rawName:'oak_planks',properties:{}},
    {epoch:1,dimension:'overworld',pos:{x:-30,y:-53,z:-88},state:'grass',stateId:id('grass'),rawName:'grass',properties:{}}]);
  for (const [name,pass,sight] of [['grass',true,false],['poppy',true,false],['stone',false,true],
    ['flowing_water',false,false],['lava',false,false],['fire',false,false],[null,false,true]]) {
    bot.cells.set(key(p),name);
    assert.equal(d.isPassable(p),pass); assert.equal(d.blocksSight(p),sight);
    assert.equal(d.blockAt(p),name==='flowing_water'?'water':name);
  }
});
test('1.20.1 block states decode enum, boolean and non-zero-based numeric properties',async t=>{
  const {bot,d}=await ready(t), updates=[];
  bot.registry.blocksByStateId=d.data.blocksByStateId;
  d.on('serverBlock',p=>updates.push(p));
  for (const [stateId,name,properties] of [
    [6005,'oak_trapdoor',{facing:'west',half:'bottom',open:true,powered:false,waterlogged:false}],
    [6014,'oak_trapdoor',{facing:'east',half:'top',open:false,powered:true,waterlogged:true}],
    [5772,'snow',{layers:1}],[5779,'snow',{layers:8}],[132,'oak_log',{axis:'z'}],
  ]) {
    const pos={x:3,y:65,z:-1};
    bot._client.emit('block_change',{location:pos,type:stateId});
    assert.deepEqual(updates.at(-1),{epoch:1,dimension:'overworld',pos,stateId,state:name,rawName:name,properties});
  }
});

test('opt-in driver navigation binds adapter policy, authoritative inventory and the legacy safe mode',async t=>{
  const {bot,d}=await ready(t,{navigationMode:'engine'});
  const body=new MineflayerAdapter({createDriver:()=>d});
  // Bind exactly as connect does, using the already-spawned fixture.
  body.profile='local'; body.driver=d; body.setEpoch(1); d.bindNavigation(body);
  assert.equal(body.terrain(),d.terrain());
  const p={x:0,y:65,z:0};
  for (const [x,z] of [[1,0],[-1,0],[0,1],[0,-1]]) for(let y=64;y<=69;y++) bot.cells.set(key({x,y,z}),'bedrock');
  body.blockPolicy.addProtectedRegion({id:'spawn',worldProfile:'local',dimension:'overworld',
    min:{x:0,y:64,z:0},max:p});
  bot.pathfinder.goto=()=>assert.fail('opt-in driver used legacy movement');
  const {Goals}=await import('../../dist/body/navigation/index.js');
  const goal=Goals.stand(p);
  assert.equal((await body.navigate(goal,{mode:'wilderness'},context())).reason,'zone_denied');
  const blocked=await body.execute('mc.move',{to:p,range:0,route:'safe'},context());
  assert.equal(blocked.status,'blocked');
  assert.equal(blocked.reached,false);
  assert.equal(bot.writes.length,0);
  assert.equal((await body.navigate(Goals.stand({...p,y:64}),{mode:'safe'},context())).basis,'observed_pose');
  const atFeet=await body.execute('mc.move',{to:{...p,y:64},range:0,route:'safe'},context());
  assert.equal(atFeet.status,'ok');
  assert.equal(atFeet.reached,true);
});
test('player ledger counts 9..45 once and maps only the player section of open and just-closed windows',async t=>{
  const {bot,d}=await ready(t), seq=[];
  d.on('serverInventory',p=>{assert.equal(p.epoch,1);seq.push(p.seq);});
  const n=count=>stack('oak_planks',count), count=()=>d.authoritativeCount('oak_planks');
  contents(bot,{0:n(64),4:n(64),5:n(64),8:n(64),9:n(1),35:n(2),36:n(3),44:n(4),45:n(5)},0,46,stack('oak_planks',64));
  assert.equal(d.session.playerCursor?.name,'oak_planks');
  assert.equal(count(),15);
  for (const i of [-1,0,4,5,8,46]) slot(bot,i,n(64));
  slot(bot,36,n(64),-1); slot(bot,36,n(64),8); assert.equal(seq.length,1);
  const window={id:3,inventoryStart:10,inventoryEnd:46,slots:Array(46)};
  bot.currentWindow=window; bot.emit('windowOpen',window);
  slot(bot,0,n(64),3); slot(bot,9,n(64),3); assert.equal(seq.length,1);
  slot(bot,10,n(7),3); assert.equal(count(),21);
  contents(bot,{0:n(64),10:n(4),37:n(2),45:n(3)},3); assert.equal(count(),14);
  bot.currentWindow=null; bot.emit('windowClose',window);
  slot(bot,37,n(1),3); assert.equal(count(),13);
  contents(bot,{10:n(63)},3,63); assert.equal(count(),13);
  contents(bot,{1:n(64),10:n(2)},3); assert.equal(count(),7);
  bot._client.emit('open_window',{windowId:4}); slot(bot,10,n(60),3); assert.equal(count(),7);
  assert.deepEqual(seq,[2,3,4,5,6]); assert.equal(d.authoritativeInventorySeq(),6);
});

test('the production navigation entry is non-destructive and settles arrival, deadline and cancellation',async t=>{
  const {bot,d}=await ready(t), c=context(), target={x:-2,y:64,z:3};
  bot.pathfinder.goto=()=>assert.fail('legacy goto');
  assert.ok((await d.v5Move({to:target,range:0,route:'safe'},c)).reached);
  assert.equal(key(bot.entity.position),key(target));
  bot.entity.position=pos(target.x+1.5,target.y,target.z+1.5);
  assert.equal((await d.v5Move({to:target,range:1.5,route:'safe'},c)).reached,true);
  bot.entity.position=pos(target.x+1.5,target.y,target.z+1.5);
  bot.freezeMovement=true;
  const timedOut=await d.v5Move({to:target,range:0,route:'safe',timeoutMs:20},c);
  assert.equal(timedOut.status,'blocked');
  assert.equal(timedOut.reached,false);
  const action=d.v5Move({to:target,range:0,route:'safe'},c); c.cancel(); await assert.rejects(action,{code:'INTERRUPTED'});
  assert.equal(await d.stopControls(),true);assert.equal(bot.keys.size,0);assert.equal(bot.writes.length,0);
});

async function readyAdapter(t,options={},driverOptions={}) {
  const {bot,d}=make(t,driverOptions);
  const body=new MineflayerAdapter({createDriver:()=>d,...options});
  await body.connect('local',1); contents(bot); bot.emit('spawn'); await body.waitForSpawn(1);
  return {bot,d,body};
}
test('V2-A regression: mc.dig does not accept predicted air',async t=>{
  const {bot,body}=await readyAdapter(t,{digConfirmTimeoutMs:15});
  const target={x:1,y:64,z:0}, next={...target,x:2}, digs=[];
  for (const p of [target,next]) bot.cells.set(key(p),'oak_log');
  bot.dig=b=>{
    digs.push(key(b.position)); bot.cells.set(key(b.position),'air');
    bot.emit('blockUpdate',b,bot.blockAt(b.position));
  };
  const res=await body.execute('mc.dig',{pos:target},context());
  assert.equal(res.obtained,0);
  assert.equal(res.effects,'unknown');
  assert.deepEqual(digs,[key(target)]);
  assert.equal(res.dug,false); assert.equal(res.broken,false); assert.ok(res.reason);
  assert.equal(body.verifier.uncertainCells.has(key(target)),true);
});
test('V2-A regression: predicted armor is absent from the equipment snapshot',async t=>{
  const {bot,d}=await ready(t);
  localItem(bot,'iron_helmet',1,5);
  assert.equal(d.snapshot().equipment.head,null);
});
test('V2-A regression: a local helmet in the target slot cannot confirm equip',async t=>{
  const {bot,d}=await ready(t);
  slot(bot,37,stack('iron_helmet',1)); localItem(bot,'iron_helmet',1,37);
  localItem(bot,'iron_helmet',1,5);
  let syncs=0; bot._syncWindow=async win=>{ assert.equal(win,bot.inventory); syncs++; };
  assert.deepEqual(await d.equipItem({item:'iron_helmet'},context()),{
    status:'unknown',item:'iron_helmet',destination:'head',equipped:false,effects:'unknown',reason:'unconfirmed_equip',
  });
  assert.equal(syncs,1);
});
test('equipment uses separate armor receipts, offhand and the selected authoritative hotbar stack',async t=>{
  const {bot,d,body}=await readyAdapter(t), events=[], seq=d.authoritativeInventorySeq();
  body.on('serverEquipment',p=>events.push([p.epoch,p.seq]));
  for (const [i,name] of [[5,'iron_helmet'],[6,'oak_log'],[7,'stone'],[8,'cobblestone']]) slot(bot,i,stack(name,1));
  assert.deepEqual(events,[[1,2],[1,3],[1,4],[1,5]]);
  assert.equal(d.authoritativeInventorySeq(),seq);
  slot(bot,45,stack('oak_planks',1)); slot(bot,38,stack('stick',1));
  bot.heldItem=localItem(bot,'stone_sword',1,39);
  const snap=()=>body.execute('mc.observe',{what:'state'},context());
  assert.equal(snap().equipment.hand,null);
  bot.heldItem.slot=38; assert.equal(snap().equipment.hand,'stick');
  bot.quickBarSlot=1; assert.equal(snap().equipment.hand,null);
  bot.quickBarSlot=2;
  assert.deepEqual(snap().equipment,{hand:'stick',offhand:'oak_planks',head:'iron_helmet',torso:'oak_log',legs:'stone',feet:'cobblestone'});
  assert.deepEqual({...snap().inventory},{oak_planks:1,stick:1});
  bot.equip=()=>assert.fail('already equipped on the server');
  assert.equal((await body.execute('mc.equip',{item:'iron_helmet'},context())).effects,'confirmed');
});
test('container generations fence old layouts, reused IDs and late close callbacks',async t=>{
  const {bot,d}=await ready(t), ledger=d.ledger;
  const window=(id,start)=>({id,inventoryStart:start,inventoryEnd:start+36,slots:Array(start+36)});
  const a=window(3,10), b=window(4,3), c=window(3,27);
  let generation=ledger.windowGeneration;
  const open=(w,type='open_window')=>{
    bot._client.emit(type,{windowId:w.id}); assert.ok(ledger.windowGeneration>generation);
    generation=ledger.windowGeneration; bot.currentWindow=w; bot.emit('windowOpen',w);
  };
  const count=()=>d.authoritativeCount('coal');
  open(a); slot(bot,10,stack('coal',1),a.id);
  bot.currentWindow=null; bot.emit('windowClose',a); assert.ok(ledger.windowGeneration>generation);
  generation=ledger.windowGeneration;
  slot(bot,10,stack('coal',2),a.id); assert.equal(count(),2);
  open(b,'open_horse_window'); slot(bot,10,stack('coal',9),a.id); assert.equal(count(),2);
  open(c); bot.emit('windowClose',a);
  slot(bot,28,stack('coal',10),a.id); contents(bot,{10:stack('coal',11)},a.id,46);
  assert.equal(count(),2); assert.equal(ledger.windowGeneration,generation);
  contents(bot,{27:stack('coal',3)},c.id,63); assert.equal(count(),3);
  slot(bot,28,stack('coal',4),c.id); assert.equal(count(),7);
  slot(bot,5,stack('iron_helmet',1));
  bot.emit('respawn'); assert.ok(ledger.windowGeneration>generation); generation=ledger.windowGeneration;
  bot.emit('windowOpen',c); bot.emit('windowClose',c); contents(bot,{27:stack('coal',15)},c.id,63);
  assert.equal(count(),0); assert.equal(d.snapshot().equipment.head,null);
  await d.disconnect(); assert.ok(ledger.windowGeneration>generation);
});
test('equip needs both halves of a slot move, including a swap; hotbar selection needs no debit',async t=>{
  const {bot,d}=await ready(t), ctx=context(), item='iron_helmet', empty={present:false};
  let syncs=0;
  const equip=destination=>d.equipItem({item,destination},ctx);
  const reset=()=>{ contents(bot,{9:stack(item,1),5:stack('stone',1)}); localItem(bot,item,1,9); };
  bot._syncWindow=async win=>{ assert.equal(win,bot.inventory); syncs++; };
  reset(); bot.equip=()=>slot(bot,5,stack(item,1));
  assert.equal((await equip('head')).effects,'unknown');
  reset(); bot.equip=()=>slot(bot,9,empty);
  assert.equal((await equip('head')).effects,'unknown');
  reset(); bot.equip=()=>slot(bot,5,stack(item,1));
  bot._syncWindow=async()=>{ syncs++; slot(bot,9,stack('stone',1)); };
  assert.equal((await equip('head')).effects,'confirmed'); assert.equal(syncs,3);

  reset(); bot.quickBarSlot=0;
  bot.equip=()=>{ bot.quickBarSlot=2; slot(bot,38,stack(item,1)); };
  bot._syncWindow=async()=>{ syncs++; };
  assert.equal((await equip('hand')).effects,'unknown');
  reset(); slot(bot,39,stack(item,1)); localItem(bot,item,1,39);
  bot.inventory.slots[9]=null;
  bot.equip=()=>{ bot.quickBarSlot=3; };
  assert.equal((await equip('hand')).effects,'confirmed'); assert.equal(syncs,4);
  reset(); bot.inventory.slots[39]=null; bot.quickBarSlot=0;
  bot.equip=()=>{ bot.quickBarSlot=2; slot(bot,9,empty); slot(bot,38,stack(item,1)); };
  assert.equal((await equip('hand')).effects,'confirmed');
  reset(); bot.equip=()=>{ slot(bot,9,empty); slot(bot,45,stack(item,1)); };
  assert.equal((await equip('off-hand')).effects,'confirmed');
});
test('equip rejects cross-generation receipts and a stalled resync is bounded',async t=>{
  const {bot,d}=await ready(t), item='iron_helmet';
  const equip=()=>d.equipItem({item},context());
  localItem(bot,item,1,9); slot(bot,9,stack(item,1));
  bot.equip=()=>{
    slot(bot,9,{present:false}); bot._client.emit('open_window',{windowId:3}); slot(bot,5,stack(item,1));
  };
  assert.equal((await equip()).effects,'unknown');
  slot(bot,5,{present:false}); slot(bot,9,stack(item,1)); bot.equip=()=>{};
  t.mock.timers.enable({apis:['setTimeout']});
  const started=Promise.withResolvers();
  bot._syncWindow=()=>{ started.resolve(); return new Promise(()=>{}); };
  const result=equip(); await started.promise; t.mock.timers.tick(1500);
  assert.equal((await result).reason,'unconfirmed_equip');
});
test('direct driver confirms a break with zero loot but not a rollback with real loot',async t=>{
  const {bot,d}=await ready(t,{digConfirmTimeoutMs:10}), pos={x:1,y:64,z:0};
  bot.cells.set(key(pos),'stone');
  bot.dig=()=>blockPacket(bot,pos,'flowing_water');
  assert.deepEqual(await d.digAt(pos,context(),()=>{}),{status:'ok',pos,block:'stone',dug:true,broken:true,obtained:0,effects:'confirmed',playerPos:{x:0.5,y:64,z:0.5}});
  bot.cells.set(key(pos),'oak_log');
  bot.dig=()=>{
    blockPacket(bot,pos,'air');
    setImmediate(()=>{ slot(bot,9,stack('oak_log',1)); blockPacket(bot,pos,'oak_log'); });
  };
  const result=await d.digAt(pos,context(),()=>{});
  assert.deepEqual([result.effects,result.broken,result.obtained,result.dug],['unknown',false,1,false]);
  assert.equal(d.verifier.uncertainCells.has(key(pos)),true);
  bot.dig=()=>assert.fail('unreconciled dig was retried');
  assert.equal((await d.digAt(pos,context(),()=>{})).effects,'unknown');
  blockPacket(bot,{...pos,x:4},'air'); d.emit('serverBlock',{epoch:0,pos,state:'air'});
  assert.equal(d.verifier.uncertainCells.has(key(pos)),true);
  blockPacket(bot,pos,'oak_log'); assert.equal(d.verifier.uncertainCells.has(key(pos)),true);
  blockPacket(bot,pos,'air'); assert.equal(d.verifier.uncertainCells.size,0);
  bot.dig=()=>{}; assert.equal((await d.digAt(pos,context(),()=>{})).effects,'unknown');
  d.setEpoch(2); assert.equal(d.verifier.uncertainCells.size,0);
});
test('physical placement holds sneak through synchronous send, then waits for both incoming receipts',async t=>{
  const {bot,d,body}=await readyAdapter(t);
  const target={x:1,y:64,z:0};
  bot.heldItem=localItem(bot,'oak_planks',2); slot(bot,36,stack('oak_planks',2));
  bot.cells.set('1,63,0','crafting_table');
  const sent=Promise.withResolvers(), write=bot._client.write;
  bot._client.write=(type,data)=>{
    write(type,data);
    if(type==='block_place'){
      assert.equal(key(data.location),'1,63,0');
      assert.equal(data.direction,1);
      assert.deepEqual([data.cursorX,data.cursorY,data.cursorZ],[.5,1,.5]);
      assert.ok(bot.keys.has('sneak'));
      sent.resolve();
    }
  };
  const plankId=d.data.blocksByName.oak_planks.minStateId;
  bot.registry.blocksByStateId[plankId]=d.data.blocksByStateId[plankId];
  const result=body.execute('mc.use',{via:'block',held:'oak_planks',posture:'sneak',aim:{pos:target},want:{block:'oak_planks'}},context());
  await Promise.race([sent.promise,result.then(()=>assert.fail('missing block_place'))]);
  assert.deepEqual(bot.writes.map(w=>w.type),['look','block_place']);
  bot._client.emit('block_change',{location:target,type:plankId});
  bot.inventory.slots[36].count=1;
  assert.ok(d.listenerCount('serverBlock')>=1); assert.equal(body.authoritativeCount('oak_planks'),2);
  slot(bot,36,stack('oak_planks',1)); assert.equal((await result).confirmed,true);
  assert.equal(bot.keys.size,0);
});
test('jump placement needs a real raised eye; stop drains the underlying look and never sends',async t=>{
  const {bot,d}=await ready(t), rising=Promise.withResolvers(), aiming=Promise.withResolvers(), looked=Promise.withResolvers();
  bot.cells.set('1,65,0','crafting_table'); localItem(bot,'oak_planks',2);slot(bot,36,stack('oak_planks',2));
  const control=bot.setControlState;
  bot.setControlState=(key,v)=>{control(key,v); if (key==='jump' && v) rising.resolve();};
  bot.lookAt=()=>{aiming.resolve(); return looked.promise;};
  const packet={epoch:1,pos:{x:1,y:66,z:0},block:'oak_planks',
    pose:{stand:{x:0,y:64,z:0},support:{x:1,y:65,z:0},face:{x:1.5,y:66.0001,z:.5},jumping:true}};
  const ctx=context(), prep=d.preparePlacement(packet,ctx);
  const canceled=assert.rejects(prep,{code:'INTERRUPTED'});
  await Promise.race([aiming.promise,prep]);
  assert.equal(bot.keys.has('sneak'),true);
  assert.equal(bot.keys.has('jump'),false,'pre-aim happens while grounded before pressing jump');
  looked.resolve();
  await Promise.race([rising.promise,prep]);
  assert.equal(bot.keys.has('jump'),true);
  bot.jumpQueued=true;
  const stopping=d.stopControls();
  await canceled; await turn();
  assert.equal(bot.keys.size,0); assert.equal(bot.jumpQueued,false);
  assert.equal(await stopping,true);
  assert.throws(()=>d.sendPlacement(packet,ctx),{code:'INTERRUPTED'}); assert.deepEqual(bot.writes.filter(w=>w.type==='block_place'),[]);
});
test('oriented stairs send the witnessed upper-half cursor on a partial side support and keep the requested rotation',async t=>{
  const {bot,body}=await readyAdapter(t,{confirmationTimeoutMs:40}), anchor={x:1,y:64,z:0}, support={x:2,y:64,z:0};
  const terrain=body.terrain();
  const state=terrain.describe({name:'stone_slab',properties:{type:'top',waterlogged:false}});
  const raw=bot.blockAt.bind(bot);
  bot.blockAt=p=>key(p)===key(support)?{name:'stone_slab',position:p,stateId:state.stateId,boundingBox:'block'}:raw(p);
  const spec=compilePlacementSpec(terrain,{pos:anchor,block:'oak_stairs',props:{half:'top',facing:'north'}});
  const packet={epoch:1,pos:anchor,block:spec.block,pose:{stand:{x:0,y:64,z:0},support,face:pos(2,64.75,.5),jumping:false},
    placementSpec:spec,footprint:spec.footprint,clickHeight:spec.clickHeight,yawHint:spec.yawHint,pitchHint:-.25};
  const ctx=context();
  localItem(bot,'oak_stairs',2);inboundList(bot,{36:stack('oak_stairs',2)});
  bot.entity.yaw=-Math.PI/2;
  bot.look=(yaw,pitch)=>{bot.entity.yaw=yaw;bot.entity.pitch=pitch;};
  const release=await body.preparePlacement(packet,ctx);
  const shots=[];
  const [stateId]=spec.footprint[0].allowedStateIds;
  bot.registry.blocksByStateId[stateId]=terrain.data.blocksByStateId[stateId];
  bot._genericPlace=(against,face,options)=>{
    const look=bot.writes.at(-1);
    assert.equal(look?.type,'look');
    assert.ok(Math.abs(look.data.yaw-(Math.PI-spec.yawHint)*180/Math.PI)<1e-7);
    assert.ok(Math.abs(look.data.pitch-.25*180/Math.PI)<1e-7);
    shots.push([against,face,options]);
    bot._client.emit('block_change',{location:anchor,type:stateId});
    slot(bot,36,stack('oak_stairs',1));
  };
  try {
    assert.equal((await body.sendPlacement(packet,ctx)).confirmed,true);
    assert.equal(shots.length,1);
    const [[against,face,options]]=shots;
    assert.equal(against.name,'stone_slab');assert.equal(key(against.position),key(support));
    assert.deepEqual([face.x,face.y,face.z],[-1,0,0]);assert.equal(options.delta.y,.75);
    assert.equal(options.forceLook,'ignore');
    assert.ok(Math.abs(bot.entity.yaw-spec.yawHint)<1e-6);assert.ok(Math.abs(bot.entity.pitch+.25)<1e-6);
  } finally {release();}
});

test('a real driver door dispatch needs both footprint cells and one authoritative debit; a protected upper cell vetoes all writes',async t=>{
  const {bot,body}=await readyAdapter(t,{confirmationTimeoutMs:25});
  const anchor={x:1,y:64,z:0}, support={x:1,y:63,z:0};
  const terrain=body.terrain(), spec=compilePlacementSpec(terrain,{pos:anchor,block:'oak_door',props:{facing:'east',open:false}});
  const packet={epoch:1,pos:anchor,block:spec.block,placementSpec:spec,footprint:spec.footprint,
    pose:{stand:{x:0,y:64,z:0},support,face:pos(1.5,64,.5),jumping:false},yawHint:spec.yawHint};
  const states=spec.footprint.map(cell=>{
    const def=terrain.describe({name:spec.block,properties:cell.expectedProps});
    assert.ok(cell.allowedStateIds.includes(def.stateId));
    bot.registry.blocksByStateId[def.stateId]=terrain.data.blocksByStateId[def.stateId];
    return [cell.pos,def.stateId];
  });
  const [lower,upper]=states, receipt=([location,type])=>bot._client.emit('block_change',{location,type});
  localItem(bot,'oak_door',3);inboundList(bot,{36:stack('oak_door',3)});
  bot.look=(yaw,pitch)=>{bot.entity.yaw=yaw;bot.entity.pitch=pitch;};
  let clicks=0, debit=3, includeUpper=true;
  bot._genericPlace=()=>{
    clicks++;receipt(lower);
    slot(bot,36,stack('oak_door',--debit));
    if(includeUpper)receipt(upper);
  };
  const attempt=async()=>{
    const ctx=context(), release=await body.preparePlacement(packet,ctx);
    try {
      return await verifyPlacement(body,body.verifier,packet,ctx,{footprint:spec.footprint});
    } finally {release();}
  };
  assert.equal((await attempt()).confirmed,true);
  localItem(bot,'oak_door',debit);
  includeUpper=false;
  await assert.rejects(attempt(),{code:'UNCONFIRMED_EFFECT'});
  assert.equal(clicks,2);assert.deepEqual([...body.verifier.uncertainCells].sort(),states.map(([at])=>key(at)).sort());
  receipt(upper);assert.equal(body.verifier.uncertainCells.size,0);

  localItem(bot,'oak_door',debit);
  body.blockPolicy.addProtectedRegion({id:'upper-protected',worldProfile:'local',dimension:'overworld',
    min:upper[0],max:upper[0]});
  await assert.rejects(attempt(),{code:'PROTECTED_REGION'});
  assert.equal(clicks,2);assert.equal(body.authoritativeCount('oak_door'),1);
});
test('a pending physical look which ignores stop cannot acknowledge a clean body',async t=>{
  const {bot,d}=await ready(t), stuck=Promise.withResolvers(), aiming=Promise.withResolvers();
  t.mock.timers.enable({apis:['setTimeout']});
  bot.lookAt=()=>{aiming.resolve();return stuck.promise;};
  const work=assert.rejects(d.v5Move({to:{x:5,y:64,z:1},range:0,route:'safe'},context()),{code:'INTERRUPTED'});
  await aiming.promise;
  const stop=d.stopControls();
  await work; t.mock.timers.tick(1500); assert.equal(await stop,false); stuck.resolve();
  bot.clearControlStates=()=>{throw Error('still moving');}; assert.equal(await d.stopControls(),false);
});
test('craft checks whole repetitions, chooses a reachable permitted table, and reports only net inbound output',async t=>{
  const {bot,d}=await ready(t),ctx=context(),table=pos(4,64,0);
  const recipe={result:{count:4},delta:[{id:id('oak_log'),count:-1},{id:id('oak_planks'),count:4}]};
  bot.cells.set(key(table),'crafting_table');
  bot.canSeeBlock=()=>assert.fail('private canSeeBlock');
  let tableArg, calls=0;
  bot.recipesFor=(type,meta,minimum,t)=>{
    assert.equal(type,id('oak_planks')); assert.equal(meta,null); assert.equal(minimum,1); tableArg=t;
    return [recipe];
  };
  bot.craft=(r,n,t)=>{
    calls++; assert.equal(r,recipe); assert.equal(n,1); assert.equal(t,tableArg);
    localItem(bot,'oak_planks',64,38); // prediction alone is not counted
    if (calls<=4) {
      const left=calls<=3 ? 3-calls : 2;
      slot(bot,9,left?stack('oak_log',left):absent);
      slot(bot,38,stack('oak_planks',5+calls*4));
    }
  };
  const craft=useTable=>d.craft({item:'oak_planks',count:3,useTable},ctx);
  contents(bot,{9:stack('oak_log',2),38:stack('oak_planks',5),45:stack('oak_log',1)});
  assert.equal(d.authoritativeCount('oak_log'),3); // the third log is outside craft's source range
  await assert.rejects(craft(true),{code:'BAD_ARGUMENT'}); assert.equal(calls,0);
  slot(bot,9,stack('oak_log',3));
  assert.deepEqual(await craft(true),{item:'oak_planks',requested:3,crafted:12,partial:false,effects:'confirmed'});
  assert.equal(key(tableArg.position),key(table));
  slot(bot,9,stack('oak_log',3));
  const partial=await craft(false); assert.equal(tableArg,null); assert.equal(partial.crafted,4);
  assert.equal(partial.partial,true); assert.equal(calls,5); assert.deepEqual(bot.writes,[]);
});

test('3x3 craft count 3 fences each operation with live table and inbound per-repetition receipts',async t=>{
  for(const mode of ['ok','no_receipt','table_removed']){
    const {bot,d}=await ready(t), at=pos(1,64,0);bot.cells.set(key(at),'crafting_table');
    const r={requiresTable:true,result:{count:1},delta:[{id:id('iron_ingot'),count:-3},{id:id('iron_pickaxe'),count:1}]};
    contents(bot,{9:stack('iron_ingot',9)});bot.recipesFor=()=>[r];
    let calls=0,syncs=0;
    bot.craft=async(recipe,n,table)=>{
      assert.equal(n,1);assert.equal(recipe,r);assert.equal(key(table.position),key(at));calls++;
      localItem(bot,'iron_pickaxe',calls); // not evidence
      const turn=calls;
      if(mode!=='no_receipt'||turn===1) setImmediate(()=>{
        slot(bot,9,turn===3?absent:stack('iron_ingot',9-3*turn));
        slot(bot,35+turn,stack('iron_pickaxe',1));
      });
      if(mode==='table_removed')bot.cells.delete(key(at));
    };
    bot._syncWindow=async()=>{ syncs++; };
    const res=await d.craft({item:'iron_pickaxe',count:3,useTable:true},context());
    assert.equal(res.requested,3);assert.equal(res.crafted,mode==='ok'?3:1);
    assert.equal(res.partial,mode!=='ok');assert.equal(res.effects,mode==='ok'?'confirmed':'partial');
    assert.equal(calls,mode==='ok'?3:mode==='no_receipt'?2:1);
    assert.equal(syncs,mode==='no_receipt'?1:0);
  }
});
test('craft preflights all repetitions and recipe returns against the authoritative storage slots',async t=>{
  const {bot,d}=await ready(t), ctx=context(), craft=(item,count)=>d.craft({item,count,useTable:false},ctx);
  let calls=0;
  const planks={result:{id:id('oak_planks'),count:4},
    delta:[{id:id('oak_log'),count:-1},{id:id('oak_planks'),count:4}]};
  // With a full backpack, using only one of two logs frees no slot. Neither
  // a predicted empty slot nor a free offhand is storage for the result.
  inboundList(bot,fullPlayerSlots({9:stack('oak_log',2)}));
  bot.recipesFor=()=>[planks];
  bot.craft=()=>{calls++;};
  await assert.rejects(craft('oak_planks',1),inventoryFullNotSent);

  // One repetition fits the existing partial stack; the second doesn't.
  inboundList(bot,fullPlayerSlots({9:stack('oak_log',3),10:stack('oak_planks',60)}));
  await assert.rejects(craft('oak_planks',2),inventoryFullNotSent);

  // There is room for the honey block, but no room for four return bottles.
  const receiptRecipe={result:{id:id('honey_block'),count:1},delta:[
    {id:id('honey_bottle'),count:-4},{id:id('honey_block'),count:1},{id:id('glass_bottle'),count:4},
  ]};
  bot.recipesFor=()=>[receiptRecipe];
  inboundList(bot,fullPlayerSlots({9:stack('honey_bottle',5),10:absent}));
  await assert.rejects(craft('honey_block',1),inventoryFullNotSent);
  assert.equal(calls,0);assert.deepEqual(bot.writes,[]);

  // Consuming the last ingredient does free its slot, before product insertion.
  bot.recipesFor=()=>[planks];
  inboundList(bot,fullPlayerSlots({9:stack('oak_log',1)}));
  bot.craft=(recipe,n,table)=>{
    calls++;assert.equal(recipe,planks);assert.equal(n,1);assert.equal(table,null);
    slot(bot,9,stack('oak_planks',4));
  };
  const done=await craft('oak_planks',1);
  assert.deepEqual([done.crafted,done.effects,calls],[4,'confirmed',1]);
});
test('equipItem equips armor by slot, and attackEntity never attacks players',async t=>{
  const {bot,d}=await ready(t), ctx=context();
  localItem(bot,'iron_helmet',1,37); localItem(bot,'stone_sword',1,38);
  contents(bot,{37:stack('iron_helmet',1),38:stack('stone_sword',1)});
  bot.getEquipmentDestSlot=dest=>({head:5,torso:6,legs:7,feet:8,'off-hand':45})[dest];
  bot.equip=async(item,dest)=>{
    if (dest==='hand') {
      bot.heldItem=item;
      if (item.slot>=36 && item.slot<=44) bot.quickBarSlot=item.slot-36;
      return;
    }
    const dst=bot.getEquipmentDestSlot(dest); bot.inventory.slots[item.slot]=null; bot.inventory.slots[dst]=item;
    slot(bot,item.slot,{present:false}); slot(bot,dst,stack(item.name,item.count));
  };
  const eq=await d.equipItem({item:'iron_helmet'},ctx);
  assert.deepEqual(eq,{status:'ok',item:'iron_helmet',destination:'head',equipped:true,effects:'confirmed'});
  assert.equal(d.snapshot().equipment.head,'iron_helmet');
  const eqSword=await d.equipItem({item:'stone_sword',destination:'hand'},ctx);
  assert.equal(eqSword.equipped,true);

  bot.entity.id=1;
  bot.entities={3:{id:3,type:'player',name:'player',username:'ZSHqwert',position:pos(1,64,0),height:1.8},
    2:{id:2,type:'mob',name:'zombie',position:pos(1,64,0),height:1.95}};
  await assert.rejects(d.attackEntity({target:'player'},ctx),{code:'POLICY_DENIED'});
  await assert.rejects(d.attackEntity({entityId:3},ctx),{code:'POLICY_DENIED'});
  delete bot.entities[3];
  const swings=[];
  bot.attack=e=>{swings.push(e.id);bot._client.emit('damage_event',{entityId:e.id,sourceTypeId:31,sourceCauseId:2,sourceDirectId:2});
    bot._client.emit('entity_status',{entityId:e.id,entityStatus:3});};
  const atk=await d.attackEntity({radius:6,maxHits:4,timeoutMs:5000},ctx);
  assert.deepEqual(swings,[2]); assert.equal(bot.heldItem.name,'stone_sword');
  assert.deepEqual([atk.target,atk.hits,atk.confirmedHits,atk.killed,atk.killCredit,atk.effects],['zombie',1,1,true,'self','confirmed']);
});

test('craft watchdog unblocks updateSlot:0 stalls via _syncWindow, recovers dirty 2x2 grid, and syncs 2x2 repetitions',async t=>{
  const {bot,d}=await ready(t), ctx=context();
  Object.assign(bot.inventory,EventEmitter.prototype);
  EventEmitter.call(bot.inventory);
  bot.inventory.slots=Array(46).fill(null);
  bot.inventory.emptySlotCount=()=>35;
  bot.inventory.slots[1]={name:'oak_planks',count:1}; // leftover dirty item in 2x2 craft slot 1
  contents(bot,{9:stack('oak_planks',4)});
  const stickRecipe={result:{count:4},delta:[{id:id('oak_planks'),count:-2},{id:id('stick'),count:4}]};
  bot.recipesFor=()=>[stickRecipe];
  let syncs=0, craftCalls=[], totalSticks=0;
  bot._syncWindow=async win=>{
    syncs++;
    if (win===bot.inventory && bot.inventory.slots[1]) {
      bot.inventory.slots[1]=null; // simulate close_window returning trapped items
    }
    queueMicrotask(()=>win.emit('updateSlot:0',null,null));
  };
  bot.craft=async(_r,n)=>{
    craftCalls.push(n);
    // Simulate a stalled updateSlot:0 wait resolved only by the watchdog's _syncWindow trigger.
    await new Promise(resolve=>bot.inventory.once('updateSlot:0',resolve));
    totalSticks+=4;
    slot(bot,37,stack('stick',totalSticks));
  };
  const res=await d.craft({item:'stick',count:2,useTable:false},ctx);
  assert.deepEqual(craftCalls,[1,1]);
  assert.equal(bot.writes.some(w=>w.type==='close_window' && w.data.windowId===0),true);
  assert.equal(syncs,3); // initial recovery and two slot-0 watchdogs; no batch-end sync
  assert.deepEqual(res,{item:'stick',requested:2,crafted:8,partial:false,effects:'confirmed'});
});

test('findBlocks exposedOnly skips buried stone; mc.dig enforces policy and mines target',async t=>{
  const policy=new BlockWritePolicy({requireAuthorizedZones:true});
  const {body,bot}=await readyAdapter(t,{blockPolicy:policy}), ctx=context();
  const buried=pos(2,61,0), exposed=pos(2,64,0);
  // Surround buried stone on all 6 faces with solid stone so it is completely enclosed.
  for (const [dx,dy,dz] of [[0,0,0],[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
    bot.cells.set(key(buried.offset(dx,dy,dz)),'stone');
  }
  bot.cells.set(key(exposed),'stone');
  localItem(bot,'wooden_pickaxe',1,36);
  contents(bot,{36:stack('wooden_pickaxe',1)});

  const onlyExposed=body.findBlocks({block:'stone',radius:10,limit:10,exposedOnly:true});
  assert.ok(onlyExposed.some(m=>key(m.pos)===key(exposed)));
  assert.ok(!onlyExposed.some(m=>key(m.pos)===key(buried)));

  policy.addAuthorizedZone({id:'quarry',worldProfile:'local',dimension:'overworld',min:exposed,max:exposed,allowDig:true});
  bot.dig=async b=>{
    bot.cells.set(key(b.position),'air');
    slot(bot,37,stack('cobblestone',1));
    blockPacket(bot,b.position,'air');
  };
  const dug=await body.execute('mc.dig',{pos:{x:2,y:64,z:0}},ctx);
  assert.equal(dug.dug,true); assert.equal(dug.block,'stone');
  const buriedRes=await body.execute('mc.dig',{pos:{x:2,y:61,z:0}},ctx);
  assert.equal(buriedRes.status,'blocked');
  assert.equal(buriedRes.reason,'occluded');
  assert.ok(buriedRes.occluderPos);
  assert.equal(buriedRes.dispatch,'notSent');

  const blocked=pos(-2,64,0); bot.cells.set(key(blocked),'stone');
  await assert.rejects(body.execute('mc.dig',{pos:{x:-2,y:64,z:0}},ctx),{code:'POLICY_DENIED'});
});

test('spawn-scoped reflexes propose only loaded escapes, throttle idle, and remove their observation hooks',async t=>{
  t.mock.timers.enable({apis:['Date']});
  const {bot,d}=make(t), intents=[]; d.on('reflex',v=>intents.push(v));
  await d.connect(1); bot.cells.set('0,64,0','lava'); bot.emit('physicsTick'); assert.deepEqual(intents,[]);
  contents(bot); bot.emit('spawn'); await d.waitForSpawn(1);
  for (const [name,feet,head,oxygen] of [['lava','lava','air',20],['fire','air','soul_fire',20],
    ['suffocation','air','stone',20],['drowning','water','water',2]]) {
    bot.cells.set('0,64,0',feet); bot.cells.set('0,65,0',head); bot.oxygenLevel=oxygen;
    t.mock.timers.tick(1500); const n=intents.length; bot.emit('physicsTick');bot.emit('physicsTick');
    assert.equal(intents.length,n+1);const {epoch,stopGeneration,survival}=intents.at(-1);
    assert.equal(epoch,1);assert.equal(stopGeneration,0);assert.equal(survival.id,'mc.move');
    assert.equal(survival.hazard,name);assert.equal(survival.args.range,.5);assert.equal(survival.args.timeoutMs,4000);
  }
  const n=intents.length, old=bot.blockAt.bind(bot);
  bot.blockAt=p=>p.x===0&&p.z===0&&p.y===64?old(p):null;
  t.mock.timers.tick(1500);bot.emit('physicsTick');assert.equal(intents.length,n);
  bot.blockAt=old;bot.cells.clear();bot.food=12;localItem(bot,'cooked_beef',1);slot(bot,36,stack('cooked_beef',1));
  t.mock.timers.tick(5000);bot.emit('physicsTick');bot.emit('physicsTick');
  assert.equal(intents.length,n+1);assert.equal(intents.at(-1).idle.id,'mc.use');
  const mob=bot.entities[7]={id:7,name:'zombie',type:'mob',position:pos(2,64,0)};
  bot.emit('entityHurt',bot.entity,mob);
  assert.equal(d.snapshot().nearby[0].related,true);t.mock.timers.tick(15001);
  assert.equal(d.snapshot().nearby[0].related,undefined);
  await d.disconnect();
  assert.equal(bot.listenerCount('physicsTick'),0);assert.equal(bot.listenerCount('entityHurt'),0);
  bot.emit('physicsTick');assert.equal(intents.length,n+1);
});

test('inDigReach falls back to visible face within 4.5 blocks when canSeeBlock rejects or center exceeds 4.5',async t=>{
  const {bot,d}=await ready(t);
  bot.canSeeBlock=()=>false;
  const edge=pos(0,68,0); bot.cells.set(key(edge),'oak_log');
  assert.equal(d.inDigReach(bot,bot.blockAt(edge)),true);
  const walled=pos(0,69,0); bot.cells.set(key(walled),'oak_log');
  assert.equal(d.inDigReach(bot,bot.blockAt(walled)),false);
});

test('seventh plank: the negative-coordinate corner uses the checked quarter point in the actual placement packet',async t=>{
  const {bot,d,body}=await readyAdapter(t), target={x:-15,y:119,z:11};
  const plankId=d.data.blocksByName.oak_planks.minStateId;
  bot.registry.blocksByStateId[plankId]=d.data.blocksByStateId[plankId];
  bot.entity.position=pos(-13.61,119,12.52);
  for(const [k,n] of [['-15,118,11','stone'],['-14,118,12','stone'],['-15,119,12','oak_planks']]) bot.cells.set(k,n);
  bot.heldItem=localItem(bot,'oak_planks',2);slot(bot,36,stack('oak_planks',2));
  bot.canSeeBlock=()=>assert.fail('private visibility check');
  const write=bot._client.write;
  bot._client.write=(type,data)=>{
    write(type,data);
    if(type==='block_place'){
      assert.equal(key(data.location),'-15,118,11');assert.equal(data.direction,1);
      assert.ok(Math.abs(data.cursorX-.75)<1e-6);assert.ok(Math.abs(data.cursorY-1)<1e-6);assert.ok(Math.abs(data.cursorZ-.25)<1e-6);
      bot._client.emit('block_change',{location:target,type:plankId});slot(bot,36,stack('oak_planks',1));
    }
  };
  assert.equal((await body.execute('mc.use',{via:'block',held:'oak_planks',aim:{pos:target},want:{block:'oak_planks'}},context())).confirmed,true);
  assert.deepEqual(bot.writes.map(w=>w.type),['look','block_place']);assert.equal(bot.keys.size,0);
});

test('equipment motion invalidates a work witness; no stale dig or non-authoritative tool is used',async t=>{
  const {bot,d}=await ready(t), target=pos(1,64,0);
  bot.cells.set(key(target),'stone');localItem(bot,'wooden_pickaxe',1);slot(bot,36,stack('wooden_pickaxe',1));
  localItem(bot,'iron_pickaxe',1,37); // local prediction, deliberately no packet
  let equips=0;
  bot.equip=item=>{equips++;assert.equal(item.name,'wooden_pickaxe');bot.heldItem=item;bot.entity.position=pos(9.5,64,.5);};
  bot.dig=()=>assert.fail('stale dig was sent');
  const movedDigRes=await d.digAt(target,{...context(),direct:true},()=>{});
  assert.equal(movedDigRes.status,'blocked');
  assert.equal(movedDigRes.reason,'out_of_reach');
  assert.equal(movedDigRes.dispatch,'notSent');
  assert.equal(equips,1);assert.equal(d.verifier.uncertainCells.size,0);
});

test('installed Mineflayer uses the supplied synchronous dig face and sends the same face on cancel',async t=>{
  const {bot,d}=await ready(t), target=pos(2,65,0);
  bot.cells.set(key(target),'oak_log');
  createDig763Plugin()(bot);
  bot.digTime=()=>20000;bot.swingArm=()=>{};
  const raw=bot.blockAt.bind(bot);
  bot.blockAt=p=>({...raw(p),position:new Vec3(p.x,p.y,p.z)});
  const controller=context();
  const sent=Promise.withResolvers(), write=bot._client.write;
  bot._client.write=(type,data)=>{write(type,data);if(type==='block_dig'&&data.status===0)sent.resolve();};
  const act=d.digAt(target,{...controller,direct:true},()=>{}), canceled=assert.rejects(act,{code:'INTERRUPTED'});
  await Promise.race([sent.promise,act]);
  assert.deepEqual(bot.writes.map(o=>[o.data.status,o.data.face]),[[0,4]]);
  controller.cancel();await canceled;
  assert.deepEqual(bot.writes.map(o=>[o.data.status,o.data.face]),[[0,4],[1,4]]);
  assert.equal(await d.stopControls(),true);
});

test('craft uses the obstruction predicate and guarded station clicks',async t=>{
  const {bot,d}=await ready(t), p=pos(2,64,0), craft=()=>d.craft({item:'oak_planks',count:1,useTable:true},context());
  const recipe={requiresTable:true,result:{count:4},delta:[{id:id('oak_log'),count:-1}]};
  contents(bot,{36:stack('oak_log',1)});
  bot.cells.set(key(p),'crafting_table');bot.cells.set('1,64,0','stone');bot.cells.set('1,65,0','stone');
  bot.canSeeBlock=()=>assert.fail('private visibility check');
  bot.recipesFor=()=>[recipe];
  bot.craft=async(r,n,table)=>{bot.activateBlock(table);slot(bot,37,stack('oak_planks',4));};
  await assert.rejects(craft(),{code:'BAD_ARGUMENT'});
  assert.deepEqual(bot.writes,[]);
  bot.cells.delete('1,64,0');bot.cells.delete('1,65,0');bot.cells.set(key(p),'crafting_table');
  assert.equal((await craft()).crafted,4);
});

test('snapshot ranks related, hostile and player before truncating nearby entities; IDs are stable',async t=>{
  const {bot,d}=await ready(t);
  for(let id=1;id<=24;id++) bot.entities[id]={id,name:'item',type:'other',position:pos(.51,64,.5)};
  bot.entities[30]={id:30,name:'zombie',type:'mob',position:pos(9.5,64,.5)};
  bot.entities[31]={id:31,name:'player',type:'player',username:'Alice',position:pos(1.5,64,0)};
  bot.entities[32]={id:32,name:'skeleton',type:'mob',position:pos(12.5,64,.5)};
  bot.emit('entityHurt',bot.entity,bot.entities[32]);
  const entries=d.snapshot().nearby;
  assert.equal(entries.length,16);assert.deepEqual(entries.slice(0,3).map(v=>v.id),[32,30,31]);
  assert.equal(entries[0].related,true);
});

test('mc.attack distinguishes authoritative hit/death, removal, third-party kill, and a missing source',async t=>{
  for(const mode of ['gone','third','sourceless']) {
    const {bot,body}=await readyAdapter(t);bot.entity.id=1;
    armFixture(bot);
    const mob=bot.entities[9]={id:9,name:'zombie',type:'mob',position:pos(1.5,64,.5),width:.6,height:1.95};
    bot.attack=e=>{
      assert.equal(e,mob);bot.emit('entityHurt',e); // legacy animation has no attribution data
      if(mode!=='sourceless')bot._client.emit('damage_event',{entityId:9,sourceTypeId:31,sourceCauseId:2,sourceDirectId:2});
      if(mode==='gone'){bot._client.emit('entity_destroy',{entityIds:[9]});delete bot.entities[9];}
      else {
        if(mode==='third')bot._client.emit('damage_event',{entityId:9,sourceTypeId:31,sourceCauseId:19,sourceDirectId:19});
        bot._client.emit('entity_status',{entityId:9,entityStatus:3});
      }
    };
    const r=await body.execute('mc.attack',{entityId:9,maxHits:1},context());
    assert.equal(r.hits,1);assert.equal(r.confirmedHits,mode==='sourceless'?0:1);
    assert.equal(r.killed,mode!=='gone');assert.equal(r.killCredit,null);assert.equal(r.effects,'confirmed');
  }
});

test('player in the sword sweep zone withholds a swing even when the named mob is legal',async t=>{
  const {bot,body}=await readyAdapter(t);bot.entity.id=1;
  bot.heldItem=localItem(bot,'stone_sword',1);slot(bot,36,stack('stone_sword',1));
  bot.entities[2]={id:2,name:'zombie',type:'mob',position:pos(1.5,64,.5),width:.6,height:1.95};
  bot.entities[3]={id:3,name:'player',type:'player',position:pos(1.7,64,.7)};
  bot.attack=()=>assert.fail('swing in the player sweep zone');
  const r=await body.execute('mc.attack',{entityId:2,timeoutMs:1000},context());assert.equal(r.hits,0);
});

test('mc.use confirms a lever via inbound targetProps, not via a local prediction',async t=>{
  const {bot,body}=await readyAdapter(t), target={x:1,y:64,z:0};
  bot.cells.set(key(target),'lever');
  const stateId=1000;
  bot.registry.blocksByStateId[stateId]={name:'lever',minStateId:stateId,states:[{name:'powered',type:'bool',num_values:2}]};
  const write=bot._client.write, use=()=>body.execute('mc.use',{via:'block',aim:{pos:target},want:{targetProps:{powered:true}}},context());
  bot._client.write=(p,d)=>{write(p,d);if(p==='block_place')bot._client.emit('block_change',{location:target,type:stateId});};
  const verified=await use();assert.deepEqual([verified.effects,verified.confirmed],['confirmed',true]);
  t.mock.timers.enable({apis:['setTimeout']});
  const raw=bot.blockAt.bind(bot);
  bot._client.write=(p,d)=>{
    write(p,d);
    if(p==='block_place')bot.blockAt=at=>key(at)===key(target)?{...raw(at),getProperties:()=>({powered:true})}:raw(at);
  };
  const pending=use();await turn();t.mock.timers.tick(2000);
  const unknown=await pending;
  assert.equal(unknown.effects,'unknown');assert.equal(unknown.confirmed,false);
});

test('real Driver observations reach the Adapter with typed autonomy priority, lifecycle and sample stamps',async t=>{
  const {bot,d,body}=await readyAdapter(t);bot.entity.id=1;
  armFixture(bot);
  const seen=[];body.on('reflex',p=>seen.push(p));
  const latest=tier=>{const r=seen.at(-1);assert.equal(r?.tier,tier);assert.equal(r.epoch,body.epoch);
    assert.ok(Number.isFinite(r.sampleAt));assert.equal(r.stopGeneration,body.stopGeneration??0);return r;};
  const zombie={id:4,name:'zombie',type:'mob',position:pos(2,64,0)};
  bot.entities[4]=zombie;bot.emit('physicsTick');assert.equal(latest(30).id,'mc.attack');
  body.setAutonomyPolicy({autoDefend:false});bot.emit('physicsTick');assert.equal(seen.length,1);
  bot.health=7;bot._client.emit('damage_event',{entityId:1,sourceTypeId:4,sourceCauseId:5,sourceDirectId:5});
  assert.equal(latest(20).id,'mc.move','automatic combat is off, but a wounded bot can escape a verified attacker');
  bot.health=4;slot(bot,45,stack('shield',1));
  const beforeImpact=seen.length;
  bot.entities[6]={id:6,name:'arrow',position:pos(1.6,64.9,.5),velocity:pos(-1.2,0,0),shooterId:4};
  bot.emit('physicsTick');
  const impact=seen.slice(beforeImpact).find(r=>r.tier===20 && r.reason==='projectile');
  assert.ok(impact && ['mc.use','mc.move'].includes(impact.id),JSON.stringify(seen.map(({tier,id,reason})=>({tier,id,reason}))));
  delete bot.entities[4];delete bot.entities[6];slot(bot,45,absent);
  localItem(bot,'cooked_beef',1);slot(bot,36,stack('cooked_beef',1));
  bot.food=17;bot.emit('health');assert.equal(latest(40).id,'mc.use');
  bot.food=20;bot.health=20;d.session.damageTracker.reset(20,0);bot.registry.supportFeature=()=>8;bot.entities[5]={id:5,name:'item',metadata:{8:1},
    position:pos(2.5,64,.5),getDroppedItem:()=>({name:'iron_ingot'})};
  bot.emit('physicsTick');assert.equal(latest(60).id,'mc.move');delete bot.entities[5];
  bot.cells.set('0,64,0','water');bot.cells.set('0,65,0','water');bot.oxygenLevel=2;bot.emit('breath');
  assert.equal(latest(10).hazard,'drowning');assert.equal(latest(10).safeOnly,true);
  body.setStopGeneration(1);body.setEpoch(2);bot.cells.clear();contents(bot);bot.emit('spawn');await body.waitForSpawn(2);
  const n=seen.length;bot.food=10;bot.emit('health');assert.equal(seen.length,n);
  bot.cells.set('0,64,0','lava');bot.emit('physicsTick');assert.equal(latest(10).hazard,'lava');
  assert.equal(latest(10).survival.stopGeneration,1);
});

test('a fatal hazard switch is a failed escape, and a later clean return also reaches the reflex outcome sink',async t=>{
  for (const switched of [true,false]) {
    const {bot,d,body}=await readyAdapter(t);
    const observed=[], results=t.mock.method(d.autonomy,'recordReflexOutcome');
    body.on('reflex',intent=>observed.push(intent.survival??intent));
    bot.cells.set('0,64,0','water');bot.cells.set('0,65,0','water');bot.oxygenLevel=2;bot.emit('breath');
    const intent=observed.at(-1);
    assert.equal(intent.tier,10);assert.equal(intent.hazard,'drowning');assert.equal(intent.id,'mc.move');
    assert.deepEqual(intent.pos,{x:.5,y:64,z:.5});assert.equal(intent.profile,'local');assert.equal(intent.dimension,'overworld');
    assert.ok(Number.isFinite(intent.sectionRev));
    for (const k of ['stateSig','regionKey','waterRegionKey','exitKey']) assert.equal(typeof intent[k],'string',k);
    assert.ok(Array.isArray(intent.alternateExits));

    bot.cells.delete('0,65,0');
    if (switched) bot.cells.set('0,64,0','lava');else bot.cells.delete('0,64,0');
    const ctx={...context(),isReflex:true,reflexHazard:intent.hazard,stopGeneration:intent.stopGeneration,reflexIntent:intent};
    const returned=await Promise.resolve().then(()=>body.execute(intent.id,intent.args,ctx)).catch(err=>err);
    const outcomes=results.mock.calls.map(call=>call.arguments[0]);
    assert.equal(outcomes.length,1);
    const [outcome]=outcomes;
    assert.equal(outcome.hazard,'drowning');assert.equal(outcome.exitKey,intent.exitKey);
    assert.equal(outcome.stateSig,intent.stateSig);
    if (switched) {
      assert.equal(d.hasActiveHazard('lava'),true);
      assert.notEqual(returned.reached,true);
      if (returned instanceof Error) {assert.equal(outcome.threw,true);assert.equal(outcome.error??outcome.err,returned);}
      else assert.equal(outcome.result?.reached,false);
    } else {
      assert.equal(returned.vitalOutcome,'no_op');assert.equal(outcome.result?.reached,false);
      assert.notEqual(outcome.threw,true);
    }
  }
});

test('explicit combat and retreat leash constraints do not send an attack or movement outside the anchor',async t=>{
  const {bot,d,body}=await readyAdapter(t);
  const leash={pos:{x:.5,y:64,z:.5},radius:1.25}, target=pos(4.5,64,.5);
  bot.entity.id=1;
  bot.entities[9]={id:9,name:'zombie',type:'mob',position:target,width:.6,height:1.95};
  bot.attack=()=>assert.fail('target lies outside the active leash');
  const control=bot.setControlState.bind(bot);
  bot.setControlState=(k,on)=>{
    control(k,on);
    assert.ok(bot.entity.position.distanceTo(leash.pos)<=leash.radius,'movement crossed the leash boundary');
  };
  for(const explicit of [true,false]) {
    const defense=await d.attackEntity({entityId:9,timeoutMs:200,...(explicit && {leash})},
      {...context(),...(!explicit && {leash})});
    assert.equal(defense.hits,0);
    assert.equal(defense.reason,'leash_exceeded');
  }
  const retreat=await body.execute('mc.move',{awayFrom:{x:0,y:64,z:0},distance:8,route:'safe',timeoutMs:1000},
    {...context(),leash});
  assert.equal(retreat.reached,false);
  assert.ok(bot.entity.position.distanceTo(leash.pos)<=leash.radius);
});

test('post-combat loot needs both the self collect packet and an authority inventory gain',async t=>{
  for(const serverCredit of [false,true]){
    const {bot,body}=await readyAdapter(t);bot.entity.id=1;bot.registry.supportFeature=()=>8;
    armFixture(bot);
    const where=pos(2.5,64,.5);
    bot.entities[9]={id:9,name:'zombie',type:'mob',position:where,width:.6,height:1.95};
    bot.attack=e=>{
      bot._client.emit('damage_event',{entityId:e.id,sourceTypeId:31,sourceCauseId:2,sourceDirectId:2});
      bot._client.emit('entity_status',{entityId:e.id,entityStatus:3});
      bot._client.emit('entity_destroy',{entityIds:[e.id]});delete bot.entities[e.id];
      bot.entities[12]={id:12,name:'item',position:where,metadata:{8:1},getDroppedItem:()=>({name:'cobblestone'})};
    };
    const control=bot.setControlState;let collected=false;
    bot.setControlState=(k,on)=>{
      control(k,on);
      const feet=bot.entity.position;
      if(k==='forward'&&on&&bot.entities[12]&&Math.abs(feet.x-where.x)<1.425&&Math.abs(feet.z-where.z)<1.425&&
          where.y+.25>feet.y-.5&&where.y<feet.y+2.3){
        bot._client.emit('collect',{collectedEntityId:12,collectorEntityId:1,pickupItemCount:2});collected=true;
        delete bot.entities[12];localItem(bot,'cobblestone',2);
        if(serverCredit)slot(bot,36,stack('cobblestone',2));
      }
    };
    const r=await body.execute('mc.attack',{entityId:9,maxHits:1},context());
    assert.equal(r.confirmedHits,1);assert.equal(r.killed,true);
    const drops=await body.execute('mc.find',{kind:'drops',radius:6},context());
    assert.equal(drops.length,1);
    await body.execute('mc.move',{to:drops[0].pos,range:0.5,route:'safe'},context());
    assert.equal(collected,true);
    assert.equal(body.authoritativeCount('cobblestone'),serverCredit?2:0);
  }
});

test('closing a container marks inventory stale and equipItem retries mid-swap cursor packets before confirming',async t=>{
  const {bot,d}=await ready(t);
  const craftingWindow={id:2,type:'minecraft:crafting',inventoryStart:10,inventoryEnd:46,slots:Array(46)};
  bot._client.emit('open_window',{windowId:2});
  bot.currentWindow=craftingWindow; bot.emit('windowOpen',craftingWindow);
  assert.equal(d.ledger.inventoryStateStale,false);
  bot.currentWindow=null; bot.emit('windowClose',craftingWindow);
  assert.equal(d.ledger.inventoryStateStale,true);

  slot(bot,9,stack('wooden_pickaxe',1));
  localItem(bot,'wooden_pickaxe',1,9);
  bot.quickBarSlot=0;

  let syncCalls=0, movedToHotbar=false;
  bot._syncWindow=async win=>{
    assert.equal(win,bot.inventory);
    syncCalls++;
    if(!movedToHotbar){
      contents(bot,{9:stack('wooden_pickaxe',1)});
      return;
    }
    if(syncCalls===2){
      bot.inventory.selectedItem={name:'wooden_pickaxe',count:1,slot:-1,type:id('wooden_pickaxe')};
      contents(bot,{});
      return;
    }
    bot.inventory.selectedItem=null;
    contents(bot,{36:stack('wooden_pickaxe',1)});
  };
  bot.equip=(item,dest)=>{
    assert.equal(dest,'hand');
    movedToHotbar=true;
    bot.heldItem=localItem(bot,'wooden_pickaxe',1,36);
  };

  const res=await d.equipItem({item:'wooden_pickaxe',destination:'hand'},context());
  assert.equal(res.equipped,true);
  assert.equal(res.effects,'confirmed');
  assert.equal(syncCalls,3);
  assert.equal(d.ledger.inventoryStateStale,false);
});

test('regression 1: syncPlayerInventory waits for ready() with null selectedItem without flooding _syncWindow',async t=>{
  const {bot,d}=await ready(t), c=context();
  bot.inventory.selectedItem=null;
  let syncCalls=0;
  bot._syncWindow=async win=>{
    assert.equal(win,bot.inventory);
    syncCalls++;
    setImmediate(()=>slot(bot,36,stack('iron_ingot',1)));
  };
  await d.syncPlayerInventory({bot,guard:c.guard,signal:c.signal},()=>d.ledger.item(36)?.name==='iron_ingot',500);
  assert.equal(syncCalls,1);
  assert.equal(d.ledger.item(36)?.name,'iron_ingot');
});

test('regression 2: 2x2 craft pre-click resyncs stale inventory',async t=>{
  const {bot,d}=await ready(t);
  contents(bot,{36:stack('oak_log',1)});
  const staleWin={id:10,inventoryStart:10,inventoryEnd:46,slots:Array(46)};
  bot._client.emit('open_window',{windowId:10});bot.currentWindow=staleWin;bot.emit('windowOpen',staleWin);
  bot.currentWindow=null;bot.emit('windowClose',staleWin);
  assert.equal(d.ledger.inventoryStateStale,true);
  const order=[];
  let crafted=false;
  bot.recipesFor=()=>[{requiresTable:false,result:{count:4},delta:[{id:id('oak_log'),count:-1},{id:id('oak_planks'),count:4}]}];
  bot._syncWindow=async()=>{order.push('sync');contents(bot,crafted?{36:stack('oak_planks',4)}:{36:stack('oak_log',1)});};
  bot.craft=async()=>{crafted=true;order.push('craft');contents(bot,{36:stack('oak_planks',4)});};
  const r=await d.craft({item:'oak_planks',count:1,useTable:false},context());
  assert.equal(r.crafted,4);
  assert.equal(order[0],'sync');
  assert.equal(order[1],'craft');
});

test('regression 3: equipItem prefers hotbar 36..44 over main inventory when destination is hand',async t=>{
  const {bot,d}=await ready(t);
  contents(bot,{9:stack('stone_sword',1),40:stack('stone_sword',1)});
  localItem(bot,'stone_sword',1,9);
  localItem(bot,'stone_sword',1,40);
  bot.quickBarSlot=0;
  let pickedSlot=null;
  bot.equip=(found,dest)=>{
    assert.equal(dest,'hand');
    pickedSlot=found.slot;
    bot.quickBarSlot=found.slot-36;
  };
  const res=await d.equipItem({item:'stone_sword',destination:'hand'},context());
  assert.equal(pickedSlot,40);
  assert.equal(res.equipped,true);
  assert.equal(res.effects,'confirmed');
});

test('regression 4: set_slot windowId -2 maps player slots into ledger and updateSlot without slots[-1] mutation',async t=>{
  const {bot,d}=await ready(t);
  const updates=[];
  bot.inventory.updateSlot=(s,item)=>updates.push([s,item?.name??null]);
  slot(bot,0,stack('stick',2),-2);
  slot(bot,9,stack('coal',3),-2);
  slot(bot,36,stack('iron_boots',1),-2);
  slot(bot,39,stack('iron_helmet',1),-2);
  slot(bot,40,stack('shield',1),-2);
  slot(bot,-1,stack('oak_planks',1),-2);
  assert.equal(d.ledger.item(36)?.name,'stick');
  assert.equal(d.ledger.item(9)?.name,'coal');
  assert.equal(d.ledger.item(8)?.name,'iron_boots');
  assert.equal(d.ledger.item(5)?.name,'iron_helmet');
  assert.equal(d.ledger.item(45)?.name,'shield');
  assert.equal(d.authoritativeCount('shield',44),0);
  assert.equal(d.authoritativeCount('shield',45),1);
  assert.equal(d.snapshot().equipment.head,'iron_helmet');
  assert.equal(Object.hasOwn(bot.inventory.slots,'-1'),false);
  assert.deepEqual(updates,[[36,'stick'],[9,'coal'],[8,'iron_boots'],[5,'iron_helmet'],[45,'shield']]);
});

test('regression 5: craft returns clean result without leaking collected drop metadata',async t=>{
  const {bot,d}=await ready(t);
  bot.registry.supportFeature=()=>8;
  d.setEpoch(3);contents(bot,{36:stack('oak_log',1)});bot.emit('spawn');await d.waitForSpawn(3);
  bot.entities[51]={id:51,name:'item',metadata:{8:1},position:pos(.6,64,.6),getDroppedItem:()=>({name:'coal'})};
  bot.recipesFor=()=>[{requiresTable:false,result:{count:4},delta:[{id:id('oak_log'),count:-1},{id:id('oak_planks'),count:4}]}];
  bot.craft=async()=>{
    bot._client.emit('collect',{collectorEntityId:bot.entity.id,collectedEntityId:51,pickupItemCount:1});
    contents(bot,{36:stack('oak_planks',4)});
  };
  const res=await d.craft({item:'oak_planks',count:1,useTable:false},context(3));
  assert.equal('collected' in res,false);
  assert.deepEqual(res,{item:'oak_planks',requested:1,crafted:4,partial:false,effects:'confirmed'});
});

test('regression 6: outbound window_click packet gate fences stale/mismatched clicks and stopControls cleans held item and window',async t=>{
  const {bot,d}=await ready(t);
  bot._client.write('window_click',{windowId:0,slot:1});
  assert.equal(bot.writes.length,0);

  let closed=0, deactivated=0;
  const win={id:5,close:()=>{closed++;bot.currentWindow=null;bot.emit('windowClose',win);}};
  bot.currentWindow=win;
  bot.usingHeldItem=true;
  bot.deactivateItem=()=>{deactivated++;bot.usingHeldItem=false;};
  const readyToStop=Promise.withResolvers();
  const op=d.operation(context(),async op=>{
    const {guard,signal}=op;
    assert.equal(bot._client.write('window_click',{windowId:5,slot:2}),false);
    assert.equal(bot.writes.length,0);
    await d.withPinnedWindowClick(d.inventoryWindow(win,op),async pin=>{
      assert.equal(bot._client.write('window_click',{windowId:0,slot:1}),false);
      assert.equal(bot.writes.length,0);
      assert.equal(pin.blocked,true);
      assert.equal(bot._client.write('close_window',{windowId:0}),false);
      assert.equal(bot.writes.length,0);
      // Once a pin is tainted by a mismatched click, further clicks on that pin stay blocked.
      assert.equal(bot._client.write('window_click',{windowId:5,slot:2}),false);
      assert.equal(bot.writes.length,0);
    });
    await d.withPinnedWindowClick(d.inventoryWindow(win,op),async()=>{
      bot._client.write('window_click',{windowId:5,slot:2});
      assert.equal(bot.writes.length,1);
      bot._client.write('close_window',{windowId:5});
      assert.equal(bot.writes.length,2);
    });
    readyToStop.resolve();
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
    guard();
  });
  op.catch(readyToStop.reject);
  await readyToStop.promise;
  assert.equal(await d.stopControls(),true);
  await assert.rejects(op,{code:'INTERRUPTED'});
  bot._client.write('close_window',{windowId:5});
  assert.equal(bot.writes.length,2);
  assert.equal(deactivated,1);
  assert.equal(closed,1);
  bot._client.write('window_click',{windowId:0,slot:3});
  assert.equal(bot.writes.length,2);
});

test('regression 9: dig snow with shovel, coupled door authorization, and levelId tracking',async t=>{
  {
    const {bot,d}=await ready(t), snowPos=pos(1,64,0);
    bot.cells.set(key(snowPos),'snow');
    contents(bot,{36:stack('iron_shovel',1)});
    localItem(bot,'iron_shovel',1,36);
    bot.dig=b=>{blockPacket(bot,b.position,'air');slot(bot,37,stack('snow',1));};
    const res=await d.digAt(snowPos,context(),()=>{});
    assert.equal(res.broken,true);
    assert.equal(res.obtained,1);
    assert.equal(res.effects,'confirmed');
  }
  {
    const {bot,d}=await ready(t), doorPos=pos(1,64,0);
    bot.cells.set(key(doorPos),'oak_door');
    const checked=[];
    await assert.rejects(
      d.cutBlock(bot.blockAt(doorPos),doorPos,{bot,guard:()=>{},signal:new AbortController().signal,wait:p=>p},
        cellPos=>{
          checked.push(key(cellPos));
          if(cellPos.y===65)throw new Error('PROTECTED_UPPER');
        },d.verifier),
      /PROTECTED_UPPER/
    );
    assert.deepEqual(checked,['1,64,0','1,65,0']);
  }
  {
    const {bot,d}=await ready(t), life=[];
    d.on('lifecycle',e=>life.push(e));
    bot._client.emit('login',{dimension:'overworld',worldName:'minecraft:alpha'});
    assert.equal(d.snapshot().levelId,'alpha');
    d.session.navigationMemory.edges.set('k',{});
    bot._client.emit('respawn',{dimension:'overworld',worldName:'minecraft:beta'});
    bot.emit('respawn');
    assert.equal(d.session.navigationMemory.edges.size,0);
    assert.equal(d.snapshot().levelId,'beta');
    assert.deepEqual(life.at(-1),{epoch:1,type:'dimension',dimension:'overworld',levelId:'beta'});
  }
});

test('regression 10: combat reachDistance, mergeEffects, ownOxygenLevel, attack_speed, reflex targetId/retreat, needsSneak, microsoft auth, and telemetry TPS',async t=>{
  {
    const {bot,d}=await ready(t);
    bot.entity.id=1;
    bot.entities[11]={id:11,name:'zombie',type:'mob',position:pos(2.5,64,.5),width:.6,height:1.95};
    const list=d.combatEntities(8);
    assert.equal(list.length,1);
    assert.equal(typeof list[0].reachDistance,'number');
    assert.ok(Number.isFinite(list[0].reachDistance));

    bot.oxygenLevel=20;
    bot._client.emit('entity_metadata',{entityId:11,metadata:[{key:1,value:30}]});
    bot.oxygenLevel=2;
    bot.emit('breath');
    assert.equal(d.ownOxygenLevel(),20);
    bot._client.emit('entity_metadata',{entityId:bot.entity.id,metadata:[{key:1,value:60}]});
    assert.equal(d.ownOxygenLevel(),4);

    bot._client.emit('entity_update_attributes',{entityId:bot.entity.id,properties:[{name:'minecraft:generic.attack_speed',value:4,modifiers:[{operation:0,amount:-2.4}]}]});
    assert.ok(Math.abs(d.session.attackSpeedAttr-1.6)<1e-6);

    bot.freezeMovement=true;
    const r=await d.v5Move({awayFrom:{x:2.5,y:64,z:0.5},distance:32,route:'safe',timeoutMs:80},context());
    bot.freezeMovement=false;
    assert.equal(r.status,'blocked');
    assert.equal(r.reached,false);
  }
  {
    t.mock.timers.enable({apis:['Date']});
    const {bot,d}=await ready(t), intents=[];
    bot.entity.id=1;
    armFixture(bot);
    d.on('reflex',v=>intents.push(v));
    const mob=bot.entities[21]={id:21,name:'zombie',type:'mob',position:pos(2.5,64,.5)};
    bot._client.emit('damage_event',{entityId:1,sourceTypeId:4,sourceCauseId:22,sourceDirectId:22});
    assert.equal(intents.at(-1).survival.id,'mc.attack');
    assert.equal(intents.at(-1).survival.targetId,21);

    t.mock.timers.tick(1500);
    mob.position=pos(14.5,64,.5);
    bot.health=6;
    const earlier=intents.length;
    bot.emit('physicsTick');
    assert.equal(intents.slice(earlier).some(r=>r.id==='mc.attack'),false,'recovery cannot issue a new attack');
    t.mock.timers.reset();
  }
  {
    const {bot,d}=await ready(t);
    bot.cells.set('1,63,0','deepslate');
    contents(bot,{36:stack('oak_planks',2)});localItem(bot,'oak_planks',2,36);
    await d.preparePlacement({epoch:1,pos:pos(1,64,0),block:'oak_planks',pose:{stand:pos(0,64,0),support:pos(1,63,0),face:pos(1.5,64,0.5),jumping:false}},context());
    assert.equal(bot.keys.has('sneak'),false);
    d.prepared.release();

    bot.cells.set('1,63,0','crafting_table');
    await d.preparePlacement({epoch:1,pos:pos(1,64,0),block:'oak_planks',pose:{stand:pos(0,64,0),support:pos(1,63,0),face:pos(1.5,64,0.5),jumping:false}},context());
    assert.equal(bot.keys.has('sneak'),true);
    d.prepared.release();
  }
});

test('regression 10b: microsoft auth separates login prompt from spawn timeout and rejects AUTH_FAILED on disconnect',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  const bot=fixtureBot(), authEvents=[];
  let seenOpts;
  const d=createMineflayerDriver({...profile,auth:'microsoft'},{
    resolveEndpoint:async()=>endpoint,
    createBotImpl:opts=>{seenOpts=opts;return bot;},
    loadPathfinder(){},
  });
  t.after(()=>d.disconnect());
  d.on('auth',e=>authEvents.push(e));
  await d.connect(1);
  assert.equal(authEvents[0].state,'pending');
  seenOpts.onMsaCode({user_code:'ABCD-EFGH',verification_uri:'https://aka.ms/devicelogin',expires_in:60});
  assert.equal(authEvents.at(-1).state,'microsoft_device_code');
  const wait=d.waitForSpawn(1);
  t.mock.timers.tick(20000);
  bot._client.emit('session');
  contents(bot);
  bot.emit('spawn');
  t.mock.timers.tick(50);
  await wait;

  const bot2=fixtureBot();
  const d2=createMineflayerDriver({...profile,auth:'microsoft'},{
    resolveEndpoint:async()=>endpoint,
    createBotImpl:()=>bot2,
    loadPathfinder(){},
  });
  t.after(()=>d2.disconnect());
  await d2.connect(1);
  const failed=assert.rejects(d2.waitForSpawn(1),{code:'AUTH_FAILED'});
  bot2.emit('end','auth cancelled');
  await failed;
});

test('regression 10c: telemetry tracks update_time server_tps and client_physics_hz separately while preserving est_tps',async t=>{
  t.mock.timers.enable({apis:['Date']});
  const {bot,d}=await ready(t);
  bot.emit('physicsTick');
  t.mock.timers.tick(50);
  bot.emit('physicsTick');
  bot._client.emit('update_time',{age:0n});
  t.mock.timers.tick(1000);
  bot._client.emit('update_time',{age:20n});
  const tel=d.telemetry();
  assert.equal(tel.server_tps,20);
  assert.equal(tel.client_physics_hz,20);
  assert.equal(tel.est_tps,20);
});

test('Wave 1: tool-gated miningCost refuses bare-hand hard blocks while soft cover/dirt remain diggable',async t=>{
  const {bot,body}=await readyAdapter(t);
  bot.blockPolicy=undefined;
  // Keep the chamber search finite. A fully open synthetic overworld would
  // correctly hit the unified search budget before proving the tool blocker.
  const raw=bot.blockAt.bind(bot);
  bot.blockAt=p=>p.x>=-2 && p.x<=7 && Math.abs(p.z)<=3 && p.y<67 ? raw(p) : null;
  // Seal target cell (4,64,0) inside a closed stone chamber so the only path requires digging stone.
  for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1]]) {
    for(let y=64;y<=66;y++) bot.cells.set(key(pos(4+dx,y,dz)),'stone');
  }
  bot.cells.set(key(pos(4,66,0)),'stone');
  const {Goals}=await import('../../dist/body/navigation/index.js');
  bot.dig=()=>assert.fail('bare-handed navigation attempted to dig stone wall');
  const blocked=await body.navigate(Goals.stand(pos(4,64,0)),{mode:'wilderness',maxBreak:6,maxPlace:0},context());
  assert.equal(blocked.reached,false);
  assert.equal(blocked.reason,'needs_tool');

  // Soft cover/dirt remain diggable bare-handed while dripstone_block/deepslate/stone return Infinity bare-handed.
  const d=body.driver;
  for(const hard of ['stone','deepslate','dripstone_block','coal_ore']) {
    const raw={name:hard,boundingBox:'block',hardness:1.5};
    assert.equal(d.miningChoice(raw,{bot},d.harvestToolPolicy(raw,bot)).costMs,Infinity);
  }
  for(const soft of ['dirt','oak_leaves','grass','snow']) {
    const raw={name:soft,boundingBox:soft==='dirt'||soft==='oak_leaves'?'block':'empty',hardness:0.5};
    assert.ok(Number.isFinite(d.miningChoice(raw,{bot},d.harvestToolPolicy(raw,bot)).costMs));
  }

  // Equipping wooden_pickaxe unlocks stone cost, while iron_ore stays gated until iron_pickaxe.
  localItem(bot,'wooden_pickaxe',1,36);
  slot(bot,36,stack('wooden_pickaxe',1));
  const stoneRaw={name:'stone',boundingBox:'block',hardness:1.5};
  assert.ok(Number.isFinite(d.miningChoice(stoneRaw,{bot},d.harvestToolPolicy(stoneRaw,bot)).costMs));
  const ironOreRaw={name:'iron_ore',boundingBox:'block',hardness:3};
  assert.equal(d.miningChoice(ironOreRaw,{bot},d.harvestToolPolicy(ironOreRaw,bot)).costMs,Infinity);
});

test('Wave 1: toolSnapshot, ThreatSample (no double armor reduction), and worldSnapshot',async t=>{
  const {bot,d,body}=await readyAdapter(t);
  bot.entity.id=1;
  bot.registry.supportFeature=()=>8;

  // ToolSnapshot excludes unconfirmed local items and broken tools; parses tier/damage/enchants.
  localItem(bot,'iron_pickaxe',1,36);
  bot.inventory.slots[36].durabilityUsed=12;
  bot.inventory.slots[36].maxDurability=250;
  bot.inventory.slots[36].enchants=[{name:'efficiency',lvl:2}];
  localItem(bot,'wooden_pickaxe',1,37);
  bot.inventory.slots[37].durabilityUsed=59;
  bot.inventory.slots[37].maxDurability=59;
  localItem(bot,'cooked_beef',4,38);
  localItem(bot,'oak_planks',16,39);
  localItem(bot,'stone_sword',1,40); // deliberately unconfirmed (not sent via set_slot)
  bot.quickBarSlot=0;
  contents(bot,{
    5:stack('iron_helmet',1),6:stack('iron_chestplate',1),
    7:stack('iron_leggings',1),8:stack('iron_boots',1),
    36:stack('iron_pickaxe',1),37:stack('wooden_pickaxe',1),
    38:stack('cooked_beef',4),39:stack('oak_planks',16),45:stack('shield',1),
  });

  const ts=body.toolSnapshot({tag:'mine'});
  assert.equal(ts.scope.tag,'mine');
  assert.equal(ts.heldSlot,36);
  assert.deepEqual(ts.usableTools.map(u=>u.name),['iron_pickaxe','shield']);
  assert.equal(ts.usableTools[0].type,'pickaxe');
  assert.equal(ts.usableTools[0].tier,'iron');
  assert.equal(ts.usableTools[0].damage,12);
  assert.equal(ts.usableTools[0].enchants[0].name,'efficiency');
  assert.equal(ts.materials.oak_planks,16);
  assert.equal(ts.food.bestSafe,'cooked_beef');

  // ThreatSample tracks authoritative armor/toughness and post-armor net HP deltas without double reduction.
  const reflexes=[];
  body.on('reflex',r=>reflexes.push(r));
  bot.entities[15]={id:15,name:'creeper',type:'mob',position:pos(3.5,64,0.5),fusing:true};
  bot.entities[16]={id:16,name:'skeleton',type:'mob',position:pos(7.5,64,0.5)};
  bot.health=14;
  bot.emit('health');
  const sample=body.threatSample();
  assert.equal(sample.armor,15);
  assert.equal(sample.toughness,0);
  assert.equal(sample.hp,14);
  assert.equal(sample.shield.equipped,true);
  assert.equal(sample.damageWindow.totalLoss,6); // exact 20 -> 14 net post-armor loss, never double-reduced
  assert.ok(sample.threats.some(th=>th.id===15 && th.fusing===true && typeof th.spawnKey==='string'));
  assert.ok(sample.threats.some(th=>th.id===16 && th.rangedLos===true && th.geometry.visible===true));
  assert.ok(reflexes.at(-1).threatSample);

  // WorldSnapshot distinguishes known | unloaded | uncertain (across driver and adapter verifiers).
  bot.cells.set('1,64,0','stone');
  bot.cells.set('2,64,0','stone');
  bot.cells.set('9,64,0',null);
  d.verifier.uncertainCells.add('1,64,0');
  body.verifier.uncertainCells.add('2,64,0');
  const ws=body.worldSnapshot();
  assert.equal(ws.readCell({x:1,y:64,z:0}).state,'uncertain');
  assert.equal(ws.readCell({x:2,y:64,z:0}).state,'uncertain');
  assert.equal(ws.readCell({x:0,y:64,z:0}).state,'known');
  assert.equal(ws.readCell({x:9,y:64,z:0}).state,'unloaded');
});

test('Wave 1: attackEntity approach returns gracefully without throwing OUT_OF_REACH and post-swing avoids 150ms sleep',async t=>{
  // 1. Unreachable target returns blocked/confirmed gracefully via non-throwing approach + stagnant guard.
  {
    const {bot,body}=await readyAdapter(t);
    bot.entity.id=1;
    // Seal zombie at (4.5, 64, 0.5) inside a closed stone cage.
    armFixture(bot);
    for(let x=3;x<=5;x++) for(let z=-1;z<=1;z++) {
      if(x===4 && z===0) {
        bot.cells.set(key(pos(x,66,z)),'stone');
      } else {
        for(let y=64;y<=66;y++) bot.cells.set(key(pos(x,y,z)),'stone');
      }
    }
    bot.entities[9]={id:9,name:'zombie',type:'mob',position:pos(4.5,64,0.5),width:0.6,height:1.95};
    bot.attack=()=>assert.fail('must not swing through sealed stone cage');
    const r=await body.execute('mc.attack',{entityId:9,maxHits:2,timeoutMs:5000},context());
    assert.equal(r.status,'blocked');
    assert.equal(r.effects,'confirmed');
    assert.equal(r.hits,0);
  }
  // 2. Post-swing does NOT blindly sleep 150ms.
  {
    const {bot,body}=await readyAdapter(t);
    bot.entity.id=1;
    armFixture(bot);
    bot.entities[9]={id:9,name:'zombie',type:'mob',position:pos(1.5,64,0.5),width:0.6,height:1.95};
    bot.attack=e=>{
      bot._client.emit('damage_event',{entityId:e.id,sourceTypeId:31,sourceCauseId:2,sourceDirectId:2});
      bot._client.emit('entity_status',{entityId:e.id,entityStatus:3});
    };
    const t0=performance.now();
    const r=await body.execute('mc.attack',{entityId:9,maxHits:1},context());
    const elapsed=performance.now()-t0;
    assert.equal(r.killed,true);
    assert.equal(r.effects,'confirmed');
    assert.ok(elapsed<120,`Expected fast post-swing without 150ms sleep, took ${elapsed.toFixed(1)}ms`);
  }
});

test('Wave 1: idle pickup ignores unattached junk and bounds valuable and attributed drops to 6m and 3m',async t=>{
  t.mock.timers.enable({apis:['Date']});
  const {bot,d}=await ready(t);
  bot.registry.supportFeature=()=>8;
  const intents=[];
  d.on('reflex',v=>{if(v.ruleId==='idle_pickup') intents.push(v);});

  // Ordinary loot without a foreground attribution must not trigger pickup.
  bot.entities[5]={id:5,name:'item',metadata:{8:1},position:pos(5.1,64,0.5),getDroppedItem:()=>({name:'cobblestone'})};
  bot.emit('physicsTick');
  assert.equal(intents.length,0);

  // Foreground digAt breaks oak_log at (2,64,0), establishing foreground safe anchor at (0,64,0).
  const logPos=pos(2,64,0);
  bot.cells.set(key(logPos),'oak_log');
  bot.dig=b=>{
    bot.cells.delete(key(b.position));
    blockPacket(bot,b.position,'air');
  };
  await d.digAt(logPos,{...context(),direct:true},()=>{});

  // Attributed oak_log drop near targetPos (within radius 3 of anchor) triggers radius-3 safeOnly pickup.
  bot.entities[6]={id:6,name:'item',metadata:{8:1},position:pos(2.5,64,0.5),getDroppedItem:()=>({name:'oak_log'})};
  t.mock.timers.tick(5000);
  bot.emit('physicsTick');
  assert.equal(intents.length,1);
  assert.equal(intents[0].idle.id,'mc.move');
  assert.equal(intents[0].idle.args.entityId,6);
  assert.equal(intents[0].idle.args.route,'safe');
  assert.equal(intents[0].idle.radius,3);
  assert.equal(intents[0].idle.item,'oak_log');
  assert.equal(intents[0].idle.safeOnly,true);

  // A valuable drop outside 6m is ignored, even after the last pickup becomes eligible for reevaluation.
  delete bot.entities[5];
  bot.entity.position=pos(4.5,64,0.5);
  bot.entities[6].position=pos(11.2,64,0.5);
  bot.entities[7]={id:7,name:'item',metadata:{8:1},position:pos(11.2,64,0.5),getDroppedItem:()=>({name:'diamond'})};
  t.mock.timers.tick(5000);
  bot.emit('physicsTick');
  assert.equal(intents.length,1);

  bot.entities[7].position=pos(10,64,0.5);
  t.mock.timers.tick(5000);
  bot.emit('physicsTick');
  assert.equal(intents.length,2);
  assert.equal(intents[1].idle.item,'diamond');
  assert.equal(intents[1].idle.radius,6);
  assert.equal(intents[1].idle.args.route,'safe');
});

test('Wave 1 follow-up: probeNavigation performs zero controls/digs, avoids write lease mutation, and respects stopGeneration/epoch',async t=>{
  const {bot,d,body}=await readyAdapter(t);
  const {GoalSet}=await import('../../dist/body/navigation/index.js');
  const startPos=pos(bot.entity.position.x,bot.entity.position.y,bot.entity.position.z);
  bot.cells.set('8,64,0','oak_log');
  bot.setControlState=()=>assert.fail('probeNavigation must never emit control states');
  bot.lookAt=()=>assert.fail('probeNavigation must never call lookAt');
  bot.dig=()=>assert.fail('probeNavigation must never call dig');

  // Probe works safely even while a write operation holds s.activeWrite, without mutating writeGeneration or activeWrite.
  const writeGate=Promise.withResolvers();
  const activeWriteOp=d.operation(context(),async()=>{ await writeGate.promise; return 'done'; });
  const writeBefore=d.session.activeWrite;
  const genBefore=d.session.writeGeneration;

  const goalSet=new GoalSet({kind:'face',targets:[{id:'log',ref:pos(8,64,0)}]});
  const probed=await body.probeNavigation(goalSet,{mode:'safe'},{...context(),stopGeneration:0,timeoutMs:1500});
  assert.equal(probed.reached,false);
  assert.equal(probed.diagnosis.code,'route_available');
  assert.deepEqual(probed.coveredIds,['log']);
  assert.deepEqual(probed.edits,{broken:0,placed:0,opened:0});
  assert.equal(bot.writes.length,0);
  assert.equal(bot.keys.size,0);
  assert.equal(key(bot.entity.position),key(startPos));
  assert.equal(d.session.activeWrite,writeBefore);
  assert.equal(d.session.writeGeneration,genBefore);

  writeGate.resolve();
  assert.equal(await activeWriteOp,'done');

  // Mid-probe stopGeneration change and stale epoch immediately interrupt probeNavigation.
  const midStop=await body.probeNavigation(goalSet,{mode:'safe'},{
    ...context(),
    stopGeneration:0,
    onSearch:()=>{ body.setStopGeneration(1); },
  });
  assert.equal(midStop.reached,false);
  assert.equal(midStop.reason,'interrupted');

  const staleStop=await body.probeNavigation(goalSet,{mode:'safe'},{...context(),stopGeneration:0});
  assert.equal(staleStop.reached,false);
  assert.equal(staleStop.reason,'interrupted');

  body.setEpoch(2);
  const staleEpoch=await body.probeNavigation(goalSet,{mode:'safe'},{...context(1),stopGeneration:1});
  assert.equal(staleEpoch.reached,false);
  assert.equal(staleEpoch.reason,'interrupted');
});

test('Wave 1 follow-up: sectionRev propagates to ThreatSample/AutonomyStack, maintenance urgent gates preemption, and attackEntity shares unreachableCache',async t=>{
  // 1. computeThreatSample().scope.sectionRev tracks worldQuery.sectionRev and observeReflex maintenance urgent gating.
  {
    t.mock.timers.enable({apis:['Date']});
    const {bot,d}=await ready(t);
    bot.entity.id=1;
    const rev0=d.worldQuery.sectionRev;
    assert.equal(d.computeThreatSample(d.session,bot,Date.now()).scope.sectionRev,rev0);

    d.worldQuery.invalidatePos(pos(1,64,0));
    const rev1=d.worldQuery.sectionRev;
    assert.ok(rev1>rev0);
    assert.equal(d.computeThreatSample(d.session,bot,Date.now()).scope.sectionRev,rev1);

    const reflexes=[];
    d.on('reflex',r=>reflexes.push(r));
    localItem(bot,'cooked_beef',1);
    slot(bot,36,stack('cooked_beef',1));

    bot.food=14;
    bot.health=18;
    bot.emit('physicsTick');
    assert.equal(reflexes.length,1);
    assert.equal(reflexes[0].id,'mc.use');
    assert.equal(reflexes[0].urgent,false);
    assert.equal(reflexes[0].idle.urgent,false);
    assert.equal(reflexes[0].threatSample.scope.sectionRev,rev1);

    t.mock.timers.tick(5000);
    bot.food=6;
    bot.emit('physicsTick');
    assert.equal(reflexes.length,2);
    assert.equal(reflexes[1].id,'mc.use');
    assert.equal(reflexes[1].urgent,true);
    assert.equal(reflexes[1].idle.urgent,true);
  }

  // 2. attackEntity shares this.autonomy.unreachableCache with AutonomyStack under matching sectionRev.
  {
    const {bot,d,body}=await readyAdapter(t);
    bot.entity.id=1;
    for(let x=3;x<=5;x++) for(let z=-1;z<=1;z++) {
      if(x===4 && z===0) {
        bot.cells.set(key(pos(x,66,z)),'stone');
      } else {
        for(let y=64;y<=66;y++) bot.cells.set(key(pos(x,y,z)),'stone');
      }
    }
    const zombie={id:9,name:'zombie',type:'mob',position:pos(4.5,64,0.5),width:0.6,height:1.95};
    armFixture(bot);
    bot.entities[9]=zombie;
    bot.attack=()=>assert.fail('must not swing through sealed stone cage');
    bot._client.emit('damage_event',{entityId:1,sourceTypeId:4,sourceCauseId:10,sourceDirectId:10});
    const r=await body.execute('mc.attack',{entityId:9,maxHits:2,timeoutMs:5000},context());
    assert.equal(r.status,'blocked');
    assert.equal(d.autonomy.unreachableCache.isUnreachable({
      target:zombie,
      defenderPos:bot.entity.position,
      sectionRev:d.worldQuery.sectionRev,
      epoch:d.epoch,
    }),true);

    // AutonomyStack reflex suppresses COMBAT_DEFENSE while sectionRev matches the shared negative cache.
    t.mock.timers.tick(1100);
    const reflexes=[];
    d.on('reflex',v=>reflexes.push(v));
    bot.emit('physicsTick');
    assert.equal(reflexes.some(v=>v.id==='mc.attack' && v.targetId===9),false);

    // Terrain invalidation bumps worldQuery.sectionRev, expiring the shared cache entry for AutonomyStack.
    d.worldQuery.invalidatePos(pos(3,64,0));
    bot.emit('physicsTick');
    assert.equal(reflexes.some(v=>v.id==='mc.attack' && v.targetId===9),true);
  }
});

test('Post-review fixes: safeDroppedItem, collect undefined entity, deep-water escape & hazard_changed, isReflex suppression',async t=>{
  // 1. Missing drop metadata does not throw in droppedItems or collect; collect tolerates destroyed/undefined entity by id.
  {
    const {bot,d}=await ready(t);
    bot.entity.id=1;
    bot.registry.supportFeature=()=>8;
    bot.entities[88]={
      id:88,name:'item',position:pos(0.8,64,0.5),
      getDroppedItem(){ throw new TypeError('Cannot read metadata[8]'); },
    };
    assert.deepEqual(d.droppedItems(5),[]);
    const dropEvents=[];
    d.on('drop',e=>dropEvents.push(e));
    d.session.trackedDrops.set(88,{id:88,item:'coal',count:1,pos:pos(0.8,64,0.5)});
    bot._client.emit('collect',{collectedEntityId:88,collectorEntityId:1,pickupItemCount:1});
    assert.equal(d.session.trackedDrops.has(88),false);
    assert.equal(dropEvents.at(-1).entityId,88);

    // Destroyed entity (bot.entities[89] === undefined) collects cleanly via trackedDrops without throwing.
    d.session.trackedDrops.set(89,{id:89,item:'oak_log',count:1,pos:pos(0.8,64,0.5)});
    bot._client.emit('collect',{collectedEntityId:89,collectorEntityId:1,pickupItemCount:1});
    assert.equal(d.session.trackedDrops.has(89),false);
    assert.equal(dropEvents.at(-1).entityId,89);
  }

  // 2. isReflex/reflexHazard forwarding suppresses foregroundAnchor and routes deep-water escape via Goals.escape + hazard_changed.
  {
    const {bot,d,body}=await readyAdapter(t);
    bot.cells.set('1,64,0','oak_log');
    bot.dig=b=>{
      bot.cells.delete(key(b.position));
      blockPacket(bot,b.position,'air');
    };
    await d.cutBlock(bot.blockAt(pos(1,64,0)),pos(1,64,0),{
      bot,guard:()=>{},signal:new AbortController().signal,wait:p=>p,isReflex:true,
    },()=>{},d.verifier);
    assert.deepEqual(d.session.foregroundAnchors,[]);

    // travelTo uses Goals.escape(reflexHazard) and reports a no-op when hazard_changed clears the hazard.
    bot.cells.set('0,64,0','water');
    bot.cells.set('0,65,0','water');
    bot.oxygenLevel=2;
    const seenGoals=[];
    const origRunNav=d.runNavigation.bind(d);
    d.runNavigation=(goal,spec,op)=>{
      seenGoals.push({goal,spec,isReflex:op.isReflex,reflexHazard:op.reflexHazard});
      bot.cells.delete('0,64,0');
      bot.cells.delete('0,65,0');
      bot.oxygenLevel=20;
      return origRunNav(goal,spec,op);
    };
    const res=await body.execute('mc.move',{to:{x:0,y:64,z:0},range:0.5,route:'safe',timeoutMs:4000},{
      ...context(),
      isReflex:true,
      reflexHazard:'drowning',
    });
    assert.equal(res.reached,false);
    assert.equal(res.vitalOutcome,'no_op');
    assert.equal(res.effects,'confirmed');
    assert.equal(seenGoals[0].goal.escape,'drowning');
    assert.equal(seenGoals[0].spec.maxBreak,0);
    assert.equal(seenGoals[0].spec.maxPlace,0);
    assert.equal(seenGoals[0].spec.allowOpenDoors,false);
  }
});

test('a drowning resample shares one search and rechecks geometry on the next observation',async t=>{
  const {bot,d}=await ready(t);
  bot.cells.set('0,64,0','water');
  bot.cells.set('0,65,0','water');
  bot.oxygenLevel=6;
  const search=t.mock.method(d,'_planDrowningEscape',()=>({candidates:[{
    pos:pos(0.5,66,0.5),ms:4500,route:[],motion:'swim_up',category:'open_water_surface',
  }]}));
  const sample=d.resampleReflex({tier:10,id:'mc.move',hazard:'drowning'});
  assert.equal(sample?.hazard,'drowning');
  assert.equal(search.mock.callCount(),1,'hazard and exit selection must share the search');
  bot.cells.delete('0,65,0'); // The fixture does not apply incoming packets to its world.
  blockPacket(bot,pos(0,65,0),'air');
  assert.equal(d.resampleReflex(sample),null,'new breathable geometry must invalidate the old hazard');
  assert.equal(search.mock.callCount(),1,'dry eyes do not need a search');
});

test('Post-review fixes: hasActiveHazard, resampleReflex, threat targetId, snow policy/cutBlock, 1-arg anchor, navigation forwarding, and adapter relays',async t=>{
  const {bot,d,body}=await readyAdapter(t);
  bot.entity.id=1;
  const authEvents=[];
  body.on('auth',e=>authEvents.push(e));
  d.emit('auth',{epoch:body.epoch,state:'authenticated'});
  assert.equal(authEvents.length,1);

  // hasActiveHazard & resampleReflex
  bot.cells.set('0,64,0','lava');
  assert.equal(body.hasActiveHazard('lava'),true);
  assert.equal(body.hasActiveHazard('drowning'),false);
  const escapeSample=body.resampleReflex({tier:20,id:'mc.move',args:{awayFrom:pos(3,64,0),distance:8,route:'safe'}});
  assert.equal(escapeSample.tier,10);
  assert.equal(escapeSample.hazard,'lava');
  bot.cells.delete('0,64,0');

  // A lethal fuse produces a typed emergency; resampling rechecks the bound entity.
  armFixture(bot);
  t.mock.timers.enable({apis:['Date']});
  const reflexes=[];
  body.on('reflex',r=>reflexes.push(r));
  slot(bot,45,stack('shield',1));
  bot.entities[14]={id:14,name:'creeper',type:'mob',position:pos(2,64,0.5),metadata:{16:-1,18:false}};
  bot.emit('physicsTick');
  assert.equal(reflexes.at(-1).tier,30);
  bot.entities[14].metadata[16]=1;
  bot.emit('physicsTick');
  t.mock.timers.tick(1350);
  bot.emit('physicsTick');
  assert.equal(reflexes.at(-1).tier,20);
  assert.equal(reflexes.at(-1).targetId,14);
  assert.equal(reflexes.at(-1).reason,'creeper_fuse');

  bot.entities[14].position=pos(2.4,64,1);
  t.mock.timers.tick(10);
  const freshThreat=body.resampleReflex(reflexes.at(-1),{epoch:body.epoch,stopGeneration:body.stopGeneration});
  assert.equal(freshThreat.targetId,14);
  assert.equal(freshThreat.args.aim.entityId,14);
  assert.ok(freshThreat.sampleAt>reflexes.at(-1).sampleAt);
  delete bot.entities[14];
  assert.equal(body.resampleReflex(freshThreat,{epoch:body.epoch,stopGeneration:body.stopGeneration}),null);

  // 1-arg recordForegroundAnchor & setEpoch/disconnect clearUnreachableCache
  body.recordForegroundAnchor({targetPos:pos(1,64,0),itemNames:new Set(['oak_log'])});
  assert.deepEqual(d.session.foregroundAnchors.at(-1).targetPos,{x:1,y:64,z:0});
  d.autonomy.unreachableCache.record({target:{id:99,name:'zombie'},epoch:d.epoch,sectionRev:d.worldQuery.sectionRev});
  assert.equal(d.autonomy.unreachableCache.size,1);
  body.setEpoch(2);
  assert.equal(d.autonomy.unreachableCache.size,0);
  bot.emit('spawn'); contents(bot); await body.waitForSpawn(2);

  // Snow layers 1 stays soft cover while layers 2-8 require shovel in harvestToolPolicy & _navigationHost.cut enforces harvestToolNames.
  const snow1={name:'snow',boundingBox:'empty',properties:{layers:1},hardness:0.1};
  const snow2={name:'snow',boundingBox:'empty',properties:{layers:2},hardness:0.1};
  assert.equal(d.harvestToolPolicy(snow1,bot).requireHarvestTool,false);
  assert.equal(d.harvestToolPolicy(snow2,bot).requireHarvestTool,true);
  delete bot.registry.blocksByName.snow.harvestTools;
  const snowPolicy=d.harvestToolPolicy(snow2,bot);
  assert.equal(snowPolicy.requireHarvestTool,true);
  assert.ok(snowPolicy.harvestToolNames.has('iron_shovel'));
  bot.cells.set('1,64,0','snow');
  const snowStateId=d.data.blocksByName.snow.minStateId+1;
  bot.blockAt=p=>key(p)==='1,64,0'?{name:'snow',type:id('snow'),stateId:snowStateId,position:p,boundingBox:'empty',properties:{layers:2}}:
    {name:p.y<64?'stone':'air',type:id(p.y<64?'stone':'air'),stateId:id(p.y<64?'stone':'air'),position:p,boundingBox:p.y<64?'block':'empty'};
  await assert.rejects(
    d._navigationHost({bot,guard:()=>{},signal:new AbortController().signal,wait:p=>p}).cut(
      bot.blockAt(pos(1,64,0)),pos(1,64,0),()=>{},{guard:()=>{}}
    ),
    {code:'BAD_ARGUMENT'}
  );

  // block_change forwards state and properties to navigationMemory.serverBlock
  bot.registry.blocksByStateId[snowStateId]=d.data.blocksByStateId[snowStateId];
  let recordedBlock=null;
  const origServerBlock=d.session.navigationMemory.serverBlock.bind(d.session.navigationMemory);
  d.session.navigationMemory.serverBlock=p=>{recordedBlock=p;return origServerBlock(p);};
  bot._client.emit('block_change',{location:pos(2,64,0),type:snowStateId});
  assert.equal(recordedBlock.state,'snow');
  assert.equal(recordedBlock.properties.layers,2);

  // navigate forwards stopGeneration to NavigationEngine
  const {GoalSet}=await import('../../dist/body/navigation/index.js');
  const gs=new GoalSet({kind:'face',targets:[{id:'far',ref:pos(8,64,0)}]});
  const navStopped=await body.navigate(gs,{mode:'safe'},{...context(2),stopGeneration:0,onSearch:()=>{body.setStopGeneration(1);}});
  assert.equal(navStopped.reached,false);
  assert.equal(navStopped.reason,'interrupted');

  // disconnect clears unreachableCache
  d.autonomy.unreachableCache.record({target:{id:77,name:'zombie'},epoch:d.epoch,sectionRev:d.worldQuery.sectionRev});
  await body.disconnect();
  assert.equal(d.autonomy.unreachableCache.size,0);
});

test('placement rejects live entity intersections at dispatch, but not items, XP or projectiles',async t=>{
  for(const [name,type,blocked] of [['player','player',true],['cow','animal',true],['boat','other',true],
    ['chest_minecart','other',true],['arrow','projectile',false],['item','other',false],['experience_orb','orb',false]]){
    const {bot,d,body}=await readyAdapter(t), target=pos(1,64,0);
    const plankId=d.data.blocksByName.oak_planks.minStateId;
    bot.registry.blocksByStateId[plankId]=d.data.blocksByStateId[plankId];
    bot.heldItem=localItem(bot,'oak_planks',2,36);slot(bot,36,stack('oak_planks',2));
    // Enter the target after station selection, during the final look.
    bot.lookAt=()=>{bot.entities[27]={id:27,name,type,position:pos(2.05,64,.5),width:.6,height:1.8};};
    let sent=0;
    const write=bot._client.write;
    bot._client.write=(packet,data)=>{
      write(packet,data);
      if(packet==='block_place'){sent++;bot._client.emit('block_change',{location:target,type:plankId});slot(bot,36,stack('oak_planks',1));}
    };
    const result=body.execute('mc.use',{via:'block',held:'oak_planks',aim:{pos:target},want:{block:'oak_planks'}},context());
    if(blocked)await assert.rejects(result,e=>e.details?.dispatch==='notSent' && e.details.reason==='occupied_by_entity');
    else assert.equal((await result).confirmed,true);
    assert.equal(sent,blocked?0:1);assert.equal(body.verifier.uncertainCells.size,0);
  }
});

test('spruce planks count:3 waits for each of three four-plank server receipts, including delayed slots',async t=>{
  for(const lag of [0,180]){
    const {bot,body,d}=await readyAdapter(t);
    contents(bot,{9:stack('spruce_log',3)});
    bot.recipesFor=()=>[{result:{count:4},delta:[{id:id('spruce_log'),count:-1},{id:id('spruce_planks'),count:4}]}];
    let calls=0;
    bot._syncWindow=async()=>{}; // A completed synchronization request is not an inbound slot update.
    bot.craft=(_recipe,n)=>{
      assert.equal(n,1);assert.equal(d.authoritativeCount('spruce_planks'),calls*4);
      const i=++calls;
      localItem(bot,'spruce_planks',i*4,38);
      const inbound=()=>{slot(bot,9,i===3?{present:false}:stack('spruce_log',3-i));slot(bot,38,stack('spruce_planks',4*i));};
      if(lag){const timer=setTimeout(inbound,lag);t.after(()=>clearTimeout(timer));}else inbound();
    };
    const r=await body.execute('mc.window',{action:'craft',item:'spruce_planks',count:3,useTable:false},context());
    assert.deepEqual(r,{status:'ok',action:'craft',item:'spruce_planks',requested:3,crafted:12,partial:false,effects:'confirmed'});
    assert.equal(d.authoritativeCount('spruce_log'),0);assert.equal(calls,3);
  }
});

test('idle proposals bind one sample of entity IDs and session exclusions to the actual executor',async t=>{
  const {bot,body,d}=await readyAdapter(t);bot.registry.supportFeature=()=>8;
  const drop=(id,x)=>({id,name:'item',metadata:{8:1},position:pos(x,64,.5),getDroppedItem:()=>({name:'oak_log',count:1})});
  d.recordForegroundAnchor({targetPos:pos(2,64,0),itemNames:new Set(['oak_log'])});
  bot.entities[5]=drop(5,2.5);bot.entities[6]=drop(6,2.6);
  let intent;body.once('reflex',e=>{intent=e.idle;});bot.emit('physicsTick');
  assert.equal(intent.id,'mc.move');
  assert.equal(intent.args.entityId,5);
  assert.equal(intent.args.route,'safe');
  assert.equal(intent.args.range,undefined);
  bot.entities[7]=drop(7,1.1);d.session.excludedDropIds.add(6);
  let probed=0, navigated=0;
  d.probeNavigation=async()=>{ probed++; return {reason:'no_stance',effects:'partial'}; };
  body.probeNavigation=d.probeNavigation;
  d.runNavigation=async goal=>{
    navigated++;
    assert.equal(goal.kind,'pickup');
    assert.deepEqual({...goal.directTarget()},{x:2.5,y:64,z:.5});
    return {reached:false,reason:'no_stance',effects:'partial'};
  };
  const r=await body.execute(intent.id,intent.args,{...context(),isReflex:true});
  assert.equal(r.status,'blocked');assert.equal(probed,0);assert.equal(navigated,1);
  const excludedRes=await body.execute('mc.move',{entityId:6,range:0.5,route:'safe'},{...context(),isReflex:true});
  assert.equal(excludedRes.status,'blocked');assert.equal(excludedRes.reason,'excluded_drop');
});

test('foreground anchors deduplicate eight break cells, expire after 15s and clear on stop/epoch/respawn',async t=>{
  t.mock.timers.enable({apis:['Date']});
  const {bot,d}=await ready(t), mark=x=>d.recordForegroundAnchor({targetPos:pos(x,64,0),itemNames:new Set(['oak_log'])});
  for(let x=0;x<10;x++)mark(x);
  mark(5);
  assert.deepEqual(d.session.foregroundAnchors.map(a=>a.targetPos.x),[2,3,4,6,7,8,9,5]);
  t.mock.timers.tick(14999);assert.equal(d.foregroundAnchors(d.session,Date.now()).length,8);
  t.mock.timers.tick(2);assert.deepEqual(d.foregroundAnchors(d.session,Date.now()),[]);
  mark(0);d.setStopGeneration(1);assert.deepEqual(d.session.foregroundAnchors,[]);
  mark(1);d.setEpoch(2);assert.deepEqual(d.session.foregroundAnchors,[]);
  mark(2);bot.game.dimension='the_nether';bot.emit('respawn');assert.deepEqual(d.session.foregroundAnchors,[]);
});

test('Stage 1 Batch 5C: observeReflex skips entity LOS for dense passive/item entities while checking hostiles and lazy player gaze',async t=>{
  t.mock.timers.enable({apis:['Date'],now:10000});
  const {bot,d}=await ready(t);
  bot.entity.id=1;
  // Predicted combat sightlines are separate from the observed entity LOS scan.
  armFixture(bot);
  const scans=t.mock.method(WorldGeometry.prototype,'entityDistance');
  const scanIds=()=>scans.mock.calls.map(c=>c.arguments[1].id);

  for(let i=0;i<20;i++) bot.entities[100+i]={id:100+i,name:'item',type:'other',position:pos(5+i*0.3,64,2)};
  for(let i=0;i<10;i++) bot.entities[200+i]={id:200+i,name:'cow',type:'animal',position:pos(5+i*0.4,64,-2),width:0.9,height:1.4};
  bot.entities[300]={id:300,name:'experience_orb',type:'orb',position:pos(6,64,1)};
  bot.entities[301]={id:301,name:'arrow',type:'projectile',position:pos(7,64,1),onGround:true};
  bot.entities[400]={id:400,name:'zombie',type:'mob',position:pos(2.5,64,0.5),width:0.6,height:1.95};
  bot.entities[500]={id:500,name:'player',type:'player',username:'Alex',position:pos(4.5,64,0.5),eyeHeight:1.62};

  const reflexes=[];
  d.on('reflex',r=>reflexes.push(r));
  bot.emit('physicsTick');
  assert.deepEqual(scanIds(),[400]);
  assert.equal(reflexes.at(-1).id,'mc.attack');
  assert.equal(reflexes.at(-1).threatSample.threats.length,1);

  delete bot.entities[400];
  bot.entities[501]={id:501,name:'player',type:'player',username:'Steve',position:pos(0.5,64,6.5),eyeHeight:1.62};
  scans.mock.resetCalls();
  t.mock.timers.tick(2000);
  bot.emit('physicsTick');
  assert.deepEqual(scanIds(),[500]);
  t.mock.timers.tick(500); bot.emit('physicsTick');
  t.mock.timers.tick(500); bot.emit('physicsTick');
  assert.equal(reflexes.at(-1).id,'mc.look');
  assert.equal(reflexes.at(-1).args.entityId,500);

  bot.cells.set('2,64,0','stone');
  bot.cells.set('2,65,0','stone');
  scans.mock.resetCalls();
  t.mock.timers.tick(5500);
  bot.emit('physicsTick');
  assert.deepEqual(scanIds(),[500,501]);
  t.mock.timers.tick(900);
  bot.emit('physicsTick');
  assert.equal(reflexes.at(-1).id,'mc.look');
  assert.equal(reflexes.at(-1).args.entityId,501);

  scans.mock.resetCalls();
  d.session.activeWrite={epoch:1,signal:new AbortController().signal,generation:999};
  bot.emit('physicsTick');
  assert.deepEqual(scanIds(),[]);
  d.session.activeWrite=null;
});

test('Stage 1 Batch 5C: snapshot().env, dimension(), pos(), isCellUncertain, and wholeCallNotSent pre-packet refusals',async t=>{
  const {bot,d}=await ready(t);
  bot.entity.id=1;
  const envEvents=[];
  d.on('environment',e=>envEvents.push(e));

  assert.equal(d.dimension(),'overworld');
  assert.deepEqual(d.pos(),{x:0.5,y:64,z:0.5});

  bot.time=null;
  assert.equal(d.snapshot().env.dayPhase,null);
  for(const [tod,phase] of [
    [0,'dawn'],[999,'dawn'],[23000,'dawn'],[24000,'dawn'],[-500,'dawn'],
    [1000,'day'],[6000,'day'],[11999,'day'],[-18000,'day'],
    [12000,'dusk'],[12999,'dusk'],[-12000,'dusk'],
    [13000,'night'],[18000,'night'],[22999,'night'],[-6000,'night'],
  ]) {
    bot.time={timeOfDay:tod,isDay:phase==='day'};
    assert.equal(d.snapshot().env.dayPhase,phase,`timeOfDay=${tod}`);
  }

  bot.isRaining=false; bot.rainState=0; bot.thunderState=0;
  assert.equal(d.snapshot().env.weather,'clear');
  bot.isRaining=true;
  assert.equal(d.snapshot().env.weather,'rain');
  bot.isRaining=false; bot.rainState=0.5;
  assert.equal(d.snapshot().env.weather,'rain');
  bot.thunderState=1;
  assert.equal(d.snapshot().env.weather,'thunder');

  const baseBlockAt=bot.blockAt.bind(bot);
  bot.blockAt=p=>({ ...baseBlockAt(p),biome:{name:'taiga'},light:5,skyLight:13 });
  assert.deepEqual(d.snapshot().env,{dayPhase:'night',weather:'thunder',biome:'taiga',light:13});

  const biomeId=Number(Object.keys(d.data.biomes)[0]);
  const expectedBiomeName=d.data.biomes[biomeId].name;
  bot.blockAt=p=>({ ...baseBlockAt(p),biome:{id:biomeId},light:9,skyLight:0 });
  assert.deepEqual(d.snapshot().env,{dayPhase:'night',weather:'thunder',biome:expectedBiomeName,light:9});

  bot.blockAt=p=>({ ...baseBlockAt(p) });
  assert.equal(d.snapshot().env.biome,null);
  assert.equal(d.snapshot().env.light,null);
  assert.equal(envEvents.length,0);

  d.session.navigationMemory.markDoor(pos(3,64,0),'oak_door');
  d.prepared={packet:{epoch:1,pos:pos(4,64,0)},guard:()=>{},release:()=>{},hit:{},sneaking:false};
  const ws=d.worldSnapshot();
  assert.equal(ws.readCell(pos(3,64,0)).state,'uncertain');
  assert.equal(ws.readCell(pos(4,64,0)).state,'uncertain');
  d.prepared=null;
  assert.equal(d.worldSnapshot().readCell(pos(4,64,0)).state,'known');

  const missingEq=await d.equipItem({item:'iron_sword'},context());
  assert.deepEqual(missingEq,{status:'blocked',item:'iron_sword',destination:'hand',equipped:false,effects:'confirmed',dispatch:'notSent',reason:'missing_item'});
  bot.recipesFor=()=>[];
  await assert.rejects(d.craft({item:'oak_planks',count:1,useTable:false},context()),e=>e.code==='BAD_ARGUMENT' && e.details?.wholeCallNotSent===true);
  const airDig=await d.digAt({x:1,y:64,z:0},context(),()=>{});
  assert.deepEqual(airDig,{status:'blocked',pos:{x:1,y:64,z:0},block:'air',dug:false,broken:false,obtained:0,effects:'confirmed',dispatch:'notSent',reason:'air',playerPos:{x:0.5,y:64,z:0.5}});
  await assert.rejects(d.attackEntity({target:'player'},context()),e=>e.code==='POLICY_DENIED' && e.details?.wholeCallNotSent===true);
});

test('Stage 1 Batch 5C: silent idle gaze lookAt preempts immediately on abort without waiting for bot.lookAt and resets idleGaze',async t=>{
  const {bot,d}=await ready(t);
  let lookAtCalls=0;
  bot.lookAt=()=>{ lookAtCalls++; return new Promise(()=>{}); };
  const c0=context();
  const preQueued=d.lookAt(pos(4,65.62,0.5),{...c0,isReflex:true});
  c0.cancel();
  await assert.rejects(preQueued,{code:'INTERRUPTED'});
  assert.equal(lookAtCalls,0);
  assert.equal(d.session.idleGaze,undefined);

  const aiming=Promise.withResolvers(), pendingLook=Promise.withResolvers();
  const cancels=[];
  bot.look=(yaw,pitch,force)=>{ cancels.push({yaw,pitch,force}); };
  bot.lookAt=()=>{ lookAtCalls++; aiming.resolve(); return pendingLook.promise; };

  const c1=context();
  const gaze=d.lookAt(pos(4,65.62,0.5),{...c1,isReflex:true});
  await aiming.promise;
  assert.equal(d.session.idleGaze,true);
  c1.cancel();
  assert.equal(cancels.length,1);
  assert.equal(cancels[0].force,true);
  await assert.rejects(gaze,{code:'INTERRUPTED'});
  assert.equal(d.session.idleGaze,false);
  assert.equal(await d.stopControls(),true);

  // Rejecting the abandoned bot.lookAt promise after abort must not emit unhandledRejection.
  pendingLook.reject(new Error('late look failure'));
  await turn();
});

test('ultrawarm comes from the joined dimension type, not its world name or static vanilla defaults',async t=>{
  const {bot,d}=await ready(t);
  assert.equal(d.snapshot().ultrawarm,null);
  const dimensionCodec=d.data.loginPacket.dimensionCodec;
  bot._client.emit('login',{dimensionCodec,worldType:'minecraft:overworld',worldName:'custom:desert'});
  assert.equal(d.snapshot().ultrawarm,false);
  for(const [type,expected] of [['the_nether',true],['the_end',false],['modded:moon',null]]){
    bot._client.emit('respawn',{dimension:'minecraft:'+type,worldName:'minecraft:overworld'});
    bot.game.dimension=type; bot.emit('game');bot.emit('respawn');
    assert.equal(d.snapshot().ultrawarm,expected);
  }
  bot._client.emit('login',{worldType:'minecraft:overworld',worldName:'minecraft:overworld'});
  assert.equal(d.snapshot().ultrawarm,null,'a new login without the codec cannot reuse an old classification');
});

async function fallBucketFixture(t,{sourceSlot=36,policy=true,latency=true,height=8,worldName='minecraft:overworld',driverOptions}={}) {
  t.mock.timers.enable({apis:['Date'],now:10000});
  const {bot,d,body}=await readyAdapter(t,{},driverOptions);
  const arbiter=new ActionArbiter(body);
  body.bindFallWaterArbiter(arbiter,d.stopLatch);
  body.setAutonomyPolicy({fallWaterReflex:policy});
  const {entity:e}=bot;
  bot.game.gameMode='survival';
  bot._client.emit('login',{worldType:'minecraft:overworld',worldName,dimensionCodec:d.data.loginPacket.dimensionCodec});
  bot.player={uuid:'local-uuid'};
  if(latency)bot._client.emit('player_info',{action:{update_latency:true},data:[{uuid:bot.player.uuid,latency:0}]});
  const read=bot.blockAt.bind(bot);
  bot.blockAt=p=>{
    const block=read(p);
    if(block) {
      block.shapes=block.boundingBox==='block'?[[0,0,0,1,1,1]]:[];
      if(block.name==='water')block.properties={level:0};
    }
    return block;
  };
  // A level=0 packet is independent of a predicted local water block.
  Object.assign(bot.registry.blocksByName.water,{minStateId:id('water'),states:[{name:'level',type:'int',num_values:16}]});
  for(const [x,z] of [[-1,0],[1,0],[0,-1],[0,1]])bot.cells.set(key(pos(x,64,z)),'stone');
  const supportKey=key(pos(0,63+height,0));
  bot.cells.set(supportKey,'stone');
  bot.quickBarSlot=0;
  bot.setQuickBarSlot=n=>{bot.quickBarSlot=n;bot._client.write('held_item_slot',{slotId:n});};
  Object.defineProperty(bot,'heldItem',{get(){return this.inventory.slots[this.quickBarSlot+36];}});
  const setSlot=(i,name)=>{if(name)localItem(bot,name,1,i);else bot.inventory.slots[i]=null;
    slot(bot,i,name?stack(name,1):{present:false});};
  setSlot(sourceSlot,'water_bucket');
  bot.activateItem=()=>{bot.usingHeldItem=true;bot._client.write('use_item',{hand:0,sequence:1});};
  const tick=()=>{t.mock.timers.tick(50);bot.emit('physicsTick');};
  e.position=pos(.5,64+height,.5);e.velocity=pos(0,0,0);e.onGround=true;
  bot._client.emit('update_time',{age:0n});
  for(let i=0;i<20;i++)tick();
  bot._client.emit('update_time',{age:20n});
  const descend=(afterTick=()=>{})=>{
    bot.cells.delete(supportKey); e.onGround=false;
    while(e.position.y>64){
      e.position=pos(.5,Math.max(64,e.position.y+e.velocity.y),.5);
      e.onGround=e.position.y===64;
      e.velocity.y=(e.velocity.y-.08)*Math.fround(.98);
      tick();afterTick();
    }
  };
  return {bot,body,d,arbiter,tick,setSlot,descend};
}

for(const sourceSlot of [36,38,12])test('fall-water orders real wire writes, dual inbound receipts and exact recovery from slot '+sourceSlot,async t=>{
  const {bot,d,body,arbiter,tick,setSlot,descend}=await fallBucketFixture(t,{sourceSlot});
  const uses=()=>bot.writes.filter(w=>w.type==='use_item').length;
  let swapped=false;
  descend(()=>{
    if(sourceSlot===12 && !swapped && bot.writes.some(w=>w.type==='window_click')) {
      const click=bot.writes.find(w=>w.type==='window_click');
      assert.deepEqual([click.data.mode,click.data.slot,click.data.mouseButton],[2,12,0]);
      assert.equal(uses(),0);
      swapped=true;setSlot(12,null);setSlot(36,'water_bucket');
    }
  });
  assert.equal(uses(),1,JSON.stringify(d.session.fallWater.controller.report()));
  assert.equal(arbiter.lease.action,'fall-water');
  const selected=bot.quickBarSlot+36, target=pos(0,64,0);
  bot.cells.set(key(target),'water');
  bot.emit('blockUpdate',null,bot.blockAt(target));setSlot(selected,'bucket');tick();
  assert.equal(d.session.fallWater.controller.report().pourConfirmed,false);
  assert.equal(uses(),1,'cached water and a transformed slot cannot authorize cleanup');
  blockPacket(bot,target,'water');tick();
  assert.equal(uses(),2);
  for(const i of bot.writes.keys())if(bot.writes[i].type==='use_item') {
    assert.deepEqual(bot.writes.slice(i-2,i+1).map(w=>w.type),['held_item_slot','position_look','use_item']);
    assert.equal(bot.writes[i-2].data.slotId,selected-36);
    assert.ok(Math.abs(bot.writes[i-1].data.pitch-90)<.01);
  }
  blockPacket(bot,target,'air');bot.cells.delete(key(target));tick();
  assert.equal(arbiter.lease.action,'fall-water');
  setSlot(selected,'water_bucket');tick();
  assert.equal(arbiter.lease,null);
  const r=body.lastFallWaterReport;
  assert.deepEqual([r.survived,r.pourConfirmed,r.cleanupConfirmed,r.leftoverCell,r.effects],[true,true,true,null,'confirmed']);
});

for(const denied of ['opt_out','foreign_lease','stopped','write_pending','no_ping','protected','aliased_world'])
  test('fall-water never sends a bucket input across '+denied,async t=>{
    const {bot,d,body,arbiter,descend}=await fallBucketFixture(t,{policy:denied!=='opt_out',latency:denied!=='no_ping',
      ...(denied==='aliased_world'&&{worldName:'modded:second_overworld'})});
    if(denied==='foreign_lease')arbiter.acquire('script',1);
    if(denied==='stopped')body.setStopGeneration(1);
    if(denied==='write_pending')d.pending.add(Promise.resolve());
    if(denied==='protected')body.blockPolicy.addProtectedRegion({id:'home',worldProfile:'local',dimension:'overworld',min:{x:0,y:64,z:0},max:{x:0,y:64,z:0}});
    descend();
    assert.deepEqual(bot.writes,[]);
  });

test('revoked post-pour ownership reports the original leftover and quarantines the real body slot',async t=>{
  const {bot,d,body,arbiter,tick,descend}=await fallBucketFixture(t);
  descend();
  assert.equal(bot.writes.filter(w=>w.type==='use_item').length,1);
  await arbiter.revoke();
  tick();
  assert.equal(arbiter.dirty,true);
  assert.deepEqual(body.lastFallWaterReport.leftoverCell,{x:0,y:64,z:0,epoch:1,dimension:'overworld'});
  assert.equal(body.lastFallWaterReport.effects,'unknown');
  assert.equal(body.lastFallWaterReport.cleanupConfirmed,false);
  assert.equal(d.lastFallWaterReport,body.lastFallWaterReport);
  assert.equal(bot.writes.filter(w=>w.type==='use_item').length,1);
});

for(const bound of ['aligned','wrong_epoch','stale','unmeasured'])test('32-block driver timing gate: '+bound,async t=>{
  const driverOptions=bound==='unmeasured'?{}:{
    getFallWaterTimingEnvelope:({epoch,dimension,now})=>({epoch:epoch+(bound==='wrong_epoch'?1:0),
      dimension,sampleAt:now-(bound==='stale'?2001:0),phaseMs:0,jitterMs:0}),
  };
  const {bot,descend,d,body}=await fallBucketFixture(t,{height:32,driverOptions});
  let firstInputAt;
  d.tryAcquireFallWaterLease=scope=>{
    const ctx=body.tryAcquireFallWaterLease(scope);
    if(ctx)ctx.markFirstInput=()=>{firstInputAt??=bot.writes.length;};
    return ctx;
  };
  descend();
  assert.equal(bot.writes.filter(w=>w.type==='use_item').length,Number(bound==='aligned'));
  assert.equal(firstInputAt,bound==='aligned'?1:undefined);
});

test('MineflayerAdapter, driver, and actionTxn share a single PlacementVerifier instance',async t=>{
  const {d,body}=await readyAdapter(t);
  assert.strictEqual(body.verifier,d.verifier);
  assert.strictEqual(d.actionTxn.placementVerifier,body.verifier);
});

test('safe move gives navigation bounded defaults, respects zeros, and keeps vital escape edit-free',async t=>{
  const {bot,d,body}=await readyAdapter(t);
  const seenSpecs=[];
  d.runNavigation=(goal,spec)=>{
    seenSpecs.push([goal.escape??goal.kind,spec.mode,spec.maxBreak,spec.maxPlace,spec.allowOpenDoors]);
    return {reached:true,pos:bot.entity.position,edits:{broken:0,placed:0},effects:'confirmed',vitalOutcome:'no_op'};
  };
  const args={to:pos(3,64,0),route:'safe'};
  await d.v5Move(args,context());
  await body.execute('mc.move',args,context());
  await body.execute('mc.move',{...args,maxBreak:2,maxPlace:1},context());
  await body.execute('mc.move',{...args,maxBreak:2,maxPlace:1},{...context(),isReflex:true,reflexHazard:'lava'});
  assert.deepEqual(seenSpecs,[
    ['point','safe',0,0,undefined],
    ['point','safe',0,0,undefined],
    ['point','safe',2,1,undefined],
    ['lava','safe',0,0,false],
  ]);
});

test('reflexContext matches normalized awayFrom and reflexExitKey after BodyPort contract normalization',async t=>{
  const {bot,d}=await readyAdapter(t);
  bot.entity.id=1;
  const retreat={awayFrom:{x:3.5,y:64,z:0.5},distance:10,route:'safe',timeoutMs:4000};
  d.stampReflex(d.session,{id:'mc.move',args:retreat,tier:20,targetId:14,epoch:d.epoch,stopGeneration:d.stopGeneration},{});
  const normalizedRetreat=validateCapabilityArgs('mc.move',retreat);
  const matchedRetreat=d.reflexContext('mc.move',normalizedRetreat,{epoch:d.epoch,stopGeneration:d.stopGeneration});
  assert.equal(matchedRetreat?.targetId,14);

  bot.cells.set('0,64,0','water');
  bot.cells.set('0,65,0','water');
  bot.oxygenLevel=2;
  const proposals=[];
  d.on('reflex',p=>proposals.push(p));
  bot.emit('breath');
  const vital=proposals.at(-1);
  assert.equal(vital.tier,10);
  assert.ok(typeof vital.exitKey==='string' && vital.exitKey.length>0);

  const normalizedMove=validateCapabilityArgs('mc.move',{to:{x:9,y:64,z:9},route:'safe'});
  const matchedVital=d.reflexContext('mc.move',normalizedMove,{
    epoch:d.epoch,
    stopGeneration:d.stopGeneration,
    reflexExitKey:vital.exitKey,
  });
  assert.equal(matchedVital?.exitKey,vital.exitKey);
  assert.equal(matchedVital?.hazard,'drowning');
});

test('syncWindowOnce removes setWindowItems and error listeners from real events.once after consecutive timeouts',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {bot,d}=await ready(t), c=context();
  bot.inventory.id=0;
  const baselineErr=bot.listenerCount('error');
  bot._syncWindow=win=>once(bot,'setWindowItems:'+win.id);

  for (let i=0;i<2;i++) {
    const sync=d.syncWindowOnce(bot.inventory,{bot,guard:c.guard,signal:c.signal},50);
    t.mock.timers.tick(50);
    assert.deepEqual(await sync,{timedOut:true});
    assert.equal(bot.listenerCount('setWindowItems:0'),0);
    assert.equal(bot.listenerCount('error'),baselineErr);
  }
});

test('stopControls returns false when no window is open and playerCursor or selectedItem is non-null',async t=>{
  const {bot,d}=await ready(t);
  assert.equal(bot.currentWindow??null,null);

  contents(bot,{},0,46,stack('oak_planks',1));
  assert.ok(d.session.playerCursor);
  assert.equal(await d.stopControls(),false);

  inboundList(bot,{});
  assert.equal(await d.stopControls(),true);

  bot.inventory.selectedItem={name:'oak_planks',count:1};
  assert.equal(await d.stopControls(),false);

  bot.inventory.selectedItem=null;
  assert.equal(await d.stopControls(),true);
});

test('releaseControlKeys clears jumpQueued, cancels active shield/bow hold safely without firing bow, and checks cursor',async t=>{
  const {bot,d}=await ready(t);
  let deactivated=0, switchedTo=null;
  bot.deactivateItem=()=>{ deactivated++; bot.usingHeldItem=false; };
  bot.setQuickBarSlot=slotId=>{ switchedTo=slotId; bot.quickBarSlot=slotId; };

  // Shield / normal active hold clears keys, jumpQueued, shieldRaised and deactivates item.
  bot.setControlState('forward',true);
  bot.setControlState('sneak',true);
  bot.jumpQueued=true;
  d.session.shieldRaised=true;
  d._activeHold={hand:0,item:'shield',isBow:false};
  bot.usingHeldItem=true;
  assert.equal(d.releaseControlKeys(),true);
  assert.equal(bot.keys.size,0);
  assert.equal(bot.jumpQueued,false);
  assert.equal(d.session.shieldRaised,false);
  assert.equal(d._activeHold,null);
  assert.equal(deactivated,1);

  // Drawn bow cancels by switching hotbar slot, never calling deactivateItem (which would loose an arrow).
  bot.quickBarSlot=2;
  bot.heldItem={name:'bow',slot:38};
  bot.usingHeldItem=true;
  d._activeHold={hand:0,item:'bow',isBow:true,quickBarSlot:2};
  bot.jumpQueued=true;
  assert.equal(d.releaseControlKeys(),true);
  assert.equal(deactivated,1);
  assert.equal(switchedTo,3);
  assert.equal(bot.usingHeldItem,false);
  assert.equal(d._activeHold,null);
  assert.equal(bot.jumpQueued,false);

  // Non-null player cursor causes releaseControlKeys() to return false.
  contents(bot,{},0,46,stack('oak_planks',1));
  assert.equal(d.releaseControlKeys(),false);
  inboundList(bot,{});
  assert.equal(d.releaseControlKeys(),true);
});

test('operation preserves reflexExitKey and reflexIntent so v5Move enforces the selected vital exit',async t=>{
  const {bot,d}=await ready(t);
  bot.cells.set('0,64,0','lava');
  bot.cells.set('1,64,0','air');
  bot.cells.set('-1,64,0','air');

  const sampleIntent={exitKey:'-1,64,0',hazard:'lava',marker:'vital'};
  const preserved=await d.operation({...context(),isReflex:true,reflexHazard:'lava',reflexExitKey:'-1,64,0',reflexIntent:sampleIntent},op=>({
    reflexExitKey:op.reflexExitKey,
    reflexIntent:op.reflexIntent,
  }));
  assert.equal(preserved.reflexExitKey,'-1,64,0');
  assert.deepEqual(preserved.reflexIntent,sampleIntent);

  // With both exits open, v5Move honors the non-first reflexExitKey ('-1,64,0') in vitalPlan.
  let seenGoal=null;
  const origRunNav=d.runNavigation.bind(d);
  d.runNavigation=(goal,spec,op)=>{
    seenGoal=goal;
    bot.entity.position=pos(-0.5,64,0.5);
    return {reached:true,pos:{x:-0.5,y:64,z:0.5},edits:{broken:0,placed:0},effects:'confirmed'};
  };
  const selectedOk=await d.v5Move(
    {to:{x:9,y:64,z:9},range:0.5,route:'safe'},
    {...context(),isReflex:true,reflexHazard:'lava',reflexExitKey:'-1,64,0',reflexIntent:sampleIntent}
  );
  assert.equal(selectedOk.reached,true);
  assert.equal(seenGoal?.vitalPlan?.exitKey,'-1,64,0');
  d.runNavigation=origRunNav;

  // Blocking '-1,64,0' while '1,64,0' remains open still rejects with NO_PATH / exit_changed.
  bot.entity.position=pos(0.5,64,0.5);
  bot.cells.set('-1,64,0','stone');
  bot.cells.set('-1,65,0','stone');
  for (const ctxExtra of [
    {reflexExitKey:'-1,64,0'},
    {reflexIntent:{exitKey:'-1,64,0'}},
  ]) {
    await assert.rejects(
      d.v5Move({to:{x:9,y:64,z:9},range:0.5,route:'safe'},{...context(),isReflex:true,reflexHazard:'lava',...ctxExtra}),
      err=>err.code==='NO_PATH' && err.details?.reason==='exit_changed'
    );
  }
});

test('craft withStationInput rejects a crafting table inside a protected or unauthorized zone with POLICY_DENIED',async t=>{
  for (const mode of ['protected','unauthorized']) {
    const policy=new BlockWritePolicy({requireAuthorizedZones:mode==='unauthorized'});
    const {bot,d,body}=await readyAdapter(t,{blockPolicy:policy});
    const tablePos=pos(2,64,0);
    bot.cells.set(key(tablePos),'crafting_table');
    if (mode==='unauthorized') {
      policy.addAuthorizedZone({id:'bench-temp',worldProfile:'local',dimension:'overworld',min:tablePos,max:tablePos,allowPlace:true,allowDig:false});
    }
    const recipe={requiresTable:true,result:{count:1},delta:[{id:id('oak_planks'),count:-2}]};
    contents(bot,{9:stack('oak_planks',4)});
    bot.recipesFor=()=>[recipe];
    let craftCalls=0;
    bot.craft=(_r,_n,table)=>{ craftCalls++; bot.activateBlock(table); };

    let flipped=false;
    bot.lookAt=()=>{
      if (flipped) return;
      flipped=true;
      if (mode==='protected') {
        policy.addProtectedRegion({id:'spawn-keep',worldProfile:'local',dimension:'overworld',min:tablePos,max:tablePos});
      } else {
        policy._authorizedZones.length=0;
      }
    };

    await assert.rejects(
      body.execute('mc.window',{action:'craft',item:'stick',count:1,useTable:true},context()),
      err=>err.code==='POLICY_DENIED' && err.details?.dispatch==='notSent'
    );
    assert.equal(craftCalls,0);
    assert.equal(bot.writes.some(w=>w.type==='block_place'),false);
  }
});

test('Codex #3a: universal window pinning blocks equipItem and hand craft across open containers and DIG_CLICK_TIMEOUT races',async t=>{
  const openContainer=(bot,windowId=8)=>{
    const win={
      id:windowId,
      type:'minecraft:generic_9x3',
      inventoryStart:27,
      inventoryEnd:63,
      slots:Array(63).fill(null),
      selectedItem:null,
      close:()=>{ bot.currentWindow=null; bot.emit('windowClose',win); },
    };
    bot._client.emit('open_window',{windowId,inventoryType:2});
    bot.currentWindow=win;
    bot.emit('windowOpen',win);
    return win;
  };

  // 1. equipItem returns blocked/window_busy with 0 wire writes when container is already open.
  {
    const {bot,d}=await ready(t);
    contents(bot,{9:stack('iron_chestplate',1)});
    localItem(bot,'iron_chestplate',1,9);
    openContainer(bot,8);
    let equipCalls=0;
    bot.equip=()=>{ equipCalls++; };
    const res=await d.equipItem({item:'iron_chestplate',slot:9,destination:'torso'},context());
    assert.equal(res.status,'blocked');
    assert.equal(res.reason,'window_busy');
    assert.equal(res.equipped,false);
    assert.equal(equipCalls,0);
    assert.equal(bot.writes.filter(w=>w.type==='window_click').length,0);
  }

  // 2. equipItem during DIG_CLICK_TIMEOUT async delay when container opens before window_click -> gatedWrite blocks click.
  {
    const {bot,d}=await ready(t);
    contents(bot,{9:stack('iron_chestplate',1)});
    localItem(bot,'iron_chestplate',1,9);
    let wireAttempt=null;
    bot.equip=async()=>{
      await new Promise(resolve=>setTimeout(resolve,15));
      openContainer(bot,8);
      wireAttempt=bot._client.write('window_click',{
        windowId:bot.currentWindow?.id??0,
        slot:9,
        mouseButton:0,
        mode:0,
        stateId:0,
        changedSlots:[],
        cursorItem:absent,
      });
    };
    const res=await d.equipItem({item:'iron_chestplate',slot:9,destination:'torso'},context());
    assert.equal(wireAttempt,false);
    assert.equal(bot.writes.length,0);
    assert.equal(res.status,'blocked');
    assert.equal(res.reason,'window_busy');
    assert.equal(res.equipped,false);
  }

  // 3. hand craft when container opens mid-bot.craft before window_click -> gatedWrite blocks click and craft rejects BODY_BUSY.
  {
    const {bot,d}=await ready(t);
    contents(bot,{36:stack('oak_log',1)});
    localItem(bot,'oak_log',1,36);
    bot.recipesFor=()=>[{requiresTable:false,result:{count:4},delta:[{id:id('oak_log'),count:-1},{id:id('oak_planks'),count:4}]}];
    let wireAttempt=null;
    bot.craft=async()=>{
      await new Promise(resolve=>setTimeout(resolve,15));
      openContainer(bot,8);
      wireAttempt=bot._client.write('window_click',{
        windowId:bot.currentWindow?.id??0,
        slot:36,
        mouseButton:0,
        mode:0,
        stateId:0,
        changedSlots:[],
        cursorItem:absent,
      });
    };
    await assert.rejects(
      d.craft({item:'oak_planks',count:1,useTable:false},context()),
      err=>err.code==='BODY_BUSY' && err.details?.dispatch==='notSent'
    );
    assert.equal(wireAttempt,false);
    assert.equal(bot.writes.length,0);
  }
});

test('Codex #4a: syncWindowOnce owns only its own once listeners and preserves concurrent setWindowItems and error listeners',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {bot,d}=await ready(t), c=context();
  bot.inventory.id=0;
  const baselineErr=bot.listenerCount('error');
  bot._syncWindow=win=>once(bot,'setWindowItems:'+win.id);

  const sync=d.syncWindowOnce(bot.inventory,{bot,guard:c.guard,signal:c.signal},40);
  const extItems=()=>{};
  const extErr=()=>{};
  bot.on('setWindowItems:0',extItems);
  bot.on('error',extErr);

  assert.equal(bot.listenerCount('setWindowItems:0'),2);
  assert.equal(bot.listenerCount('error'),baselineErr+2);

  t.mock.timers.tick(40);
  assert.deepEqual(await sync,{timedOut:true});
  assert.deepEqual(bot.rawListeners('setWindowItems:0'),[extItems]);
  assert.equal(bot.listenerCount('error'),baselineErr+1);
  assert.ok(bot.rawListeners('error').includes(extErr));
});

test('Codex #4b: stopControls returns false when closing an open window throws while bot.currentWindow stays open',async t=>{
  const {bot,d}=await ready(t);
  const win={id:9,close:()=>{ throw new Error('close_failed'); }};
  bot.currentWindow=win;
  assert.equal(await d.stopControls(),false);
  assert.strictEqual(bot.currentWindow,win);
});

test('P0/P1 driver fixes: digAt options/compatibility/blocked, equipItem offhand, v5Move flags/near/effects, snapshot, listeners, ambience & 4Hz LOS',async t=>{
  t.mock.timers.enable({apis:['Date'],now:50000});
  const worldEvents=new EventEmitter();
  const bot=fixtureBot();
  bot.world=worldEvents;
  bot.entity.id=1;
  bot.entity.onGround=true;
  bot.entity.isInWater=false;
  bot.entity.isInLava=false;
  const d=createMineflayerDriver({...profile,owners:[{name:'Boss',uuid:'boss-uuid'}]},{
    resolveEndpoint:async()=>endpoint,
    createBotImpl:()=>bot,
    loadPathfinder(){},
  });
  t.after(()=>d.disconnect());
  await d.connect(1);
  contents(bot,{36:stack('wooden_pickaxe',1),37:stack('shield',1)});
  localItem(bot,'wooden_pickaxe',1,36);
  localItem(bot,'shield',1,37);
  bot._client.emit('entity_metadata',{entityId:1,metadata:[{key:1,value:255}]});
  bot.emit('spawn');
  await d.waitForSpawn(1);

  // 1. Listener deduplication across bot and bot.world + single patchPos/invalidatePos per block_change
  assert.equal(worldEvents.listenerCount('blockUpdate'),0);
  assert.equal(worldEvents.listenerCount('chunkColumnLoad'),0);
  let patchCalls=0;
  const origPatch=d.worldQuery.patchPos.bind(d.worldQuery);
  d.worldQuery.patchPos=(...args)=>{ patchCalls++; return origPatch(...args); };
  bot._client.emit('block_change',{location:{x:1,y:64,z:0},type:id('stone')});
  assert.equal(patchCalls,1);

  // 2. snapshot enrichment
  const snap=d.snapshot();
  assert.equal(snap.onGround,true);
  assert.equal(snap.oxygen,17);
  assert.equal(snap.isInWater,false);
  assert.equal(snap.isInLava,false);
  assert.ok(Array.isArray(snap.potionEffects));
  assert.equal(snap.hotbar.length,9);
  assert.equal(snap.hotbar[0].name,'wooden_pickaxe');
  assert.equal(snap.loadedChunkRadius,null);

  // 3. equipItem offhand alias + missing_item blocked shape
  bot.getEquipmentDestSlot=dest=>({head:5,torso:6,legs:7,feet:8,'off-hand':45})[dest];
  bot.equip=async(item,dest)=>{
    if (dest==='hand') {
      bot.heldItem=item;
      if (item.slot>=36 && item.slot<=44) bot.quickBarSlot=item.slot-36;
      return;
    }
    const dst=bot.getEquipmentDestSlot(dest);
    bot.inventory.slots[item.slot]=null;
    bot.inventory.slots[dst]=item;
    slot(bot,item.slot,{present:false});
    slot(bot,dst,stack(item.name,item.count));
  };
  const eqOff=await d.equipItem({item:'shield',destination:'offhand'},context());
  assert.deepEqual(eqOff,{status:'ok',item:'shield',destination:'off-hand',equipped:true,effects:'confirmed'});
  const eqMissing=await d.equipItem({item:'iron_sword'},context());
  assert.equal(eqMissing.status,'blocked');
  assert.equal(eqMissing.reason,'missing_item');
  assert.equal(eqMissing.dispatch,'notSent');

  // 4. digAt: collect:false skips 1000ms pickup wait, stone->deepslate compatibility works, bedrock/missing_tool return blocked
  const digPos=pos(1,64,0);
  bot.cells.set(key(digPos),'stone');
  const origDigLookAt=bot.lookAt;
  bot.lookAt=(...a)=>{
    bot.cells.set(key(digPos),'deepslate'); // mutate block between precheck & beforeSend swing
    return origDigLookAt.apply(bot,a);
  };
  bot.dig=async b=>{
    assert.equal(b.name,'deepslate');
    blockPacket(bot,digPos,'air');
  };
  const digStart=performance.now();
  const resDig=await d.digAt(digPos,{...context(),collect:false},()=>{});
  bot.lookAt=origDigLookAt;
  assert.equal(resDig.status,'ok');
  assert.equal(resDig.broken,true);
  assert.ok(performance.now()-digStart<250);

  bot.registry.blocksByName.bedrock={id:999,name:'bedrock',diggable:false};
  bot.cells.set(key(digPos),'bedrock');
  const unbreakRes=await d.digAt(digPos,context(),()=>{});
  assert.equal(unbreakRes.status,'blocked');
  assert.equal(unbreakRes.reason,'unbreakable');

  bot.cells.set(key(digPos),'iron_ore');
  const needsToolRes=await d.digAt(digPos,{...context(),requireDrops:true},()=>{});
  assert.equal(needsToolRes.status,'blocked');
  assert.equal(needsToolRes.reason,'needs_tool');

  const farStone=pos(8,64,0);
  bot.cells.set(key(farStone),'stone');
  const noApproachRes=await d.digAt(farStone,{...context(),autoApproach:false},()=>{});
  assert.equal(noApproachRes.status,'blocked');
  assert.equal(noApproachRes.reason,'out_of_reach');

  // 5. v5Move preserves diagnostics and flags; a sealed near stays a face goal.
  const capturedSpecs=[];
  const origRunNav=d.runNavigation.bind(d);
  d.runNavigation=async(goal,spec)=>{
    capturedSpecs.push({goal,spec});
    return {reached:false,pos:{...bot.entity.position},edits:{broken:0,placed:0},effects:'partial',reason:'no_path',diagnosis:{code:'no_path'},frontier:{x:0.5,y:64,z:0.5},retryOn:null};
  };
  const moveFail=await d.v5Move({to:{x:12,y:64,z:0},allowBridge:true,allowPillar:false,allowParkour:true},context());
  assert.equal(capturedSpecs[0].spec.allowBridge,true);
  assert.equal(capturedSpecs[0].spec.allowPillar,false);
  assert.equal(capturedSpecs[0].spec.allowParkour,true);
  assert.equal(moveFail.status,'blocked');
  assert.equal(moveFail.effects,'confirmed');
  assert.deepEqual(moveFail.diagnosis,{code:'no_path'});
  assert.deepEqual(moveFail.frontier,{x:0.5,y:64,z:0.5});
  assert.equal(moveFail.retryOn,null);
  for (const [dx,dy,dz] of [[0,0,0],[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
    bot.cells.set(key({x:5+dx,y:64+dy,z:5+dz}),'stone');
  }
  await d.v5Move({near:{x:5,y:64,z:5},range:4},context());
  assert.equal(capturedSpecs[0].goal.kind,'point');
  assert.equal(capturedSpecs[1].goal.kind,'face');
  assert.equal(capturedSpecs[1].goal.matches(bot.entity,d.terrain()),false);
  d.runNavigation=origRunNav;

  // 6. Edge-triggered ambience events + 4Hz entity LOS raycast throttling (while 20Hz hazards remain instantaneous)
  const envLog=[];
  d.on('environment',e=>envLog.push(e));
  bot.isRaining=false; bot.rainState=0; bot.thunderState=0;
  bot.time={timeOfDay:6000,isDay:true};
  const scans=t.mock.method(WorldGeometry.prototype,'entityDistance');
  const losCalls=()=>scans.mock.calls.filter(c=>c.arguments[1].id===70).length;
  bot.entities[70]={id:70,name:'zombie',type:'mob',position:pos(6,64,0),width:0.6,height:1.95};
  bot.emit('physicsTick'); // baseline tick: sets weather/dayPhase baseline and runs initial LOS check (1)
  assert.equal(losCalls(),1);
  assert.equal(envLog.length,0);

  t.mock.timers.tick(50);
  bot.emit('physicsTick'); // <250ms -> LOS throttled (still 1)
  assert.equal(losCalls(),1);

  t.mock.timers.tick(250);
  bot.isRaining=true;
  bot.entities[71]={id:71,type:'player',name:'player',username:'Boss',uuid:'boss-uuid',position:pos(4,64,0),eyeHeight:1.62};
  bot.emit('physicsTick'); // >=250ms -> LOS refreshes (2) + weather + owner_near emitted
  assert.equal(losCalls(),2);
  assert.ok(envLog.some(e=>e.type==='weather' && e.weather==='rain'));
  assert.ok(envLog.some(e=>e.type==='owner_near' && e.player==='Boss'));
});

test('SF3/SF5/MF7: chunkColumnLoad/Unload purge projectedDigs/Places, origin-based entity/drop queries, and single-item processing move evidence',async t=>{
  const {bot,d}=await ready(t);
  bot.registry.supportFeature=()=>8;

  // SF3: chunkColumnLoad & chunkColumnUnload purge projectedPlaces only in target chunk
  const inDig=pos(16,64,-16), inPlace=pos(31,64,-1), otherDig=pos(1,64,1);
  bot.cells.set(key(inDig),'stone');
  bot.cells.set(key(inPlace),'stone');
  bot.cells.set(key(otherDig),'stone');
  d.session.projectedPlaces.add(key(inDig));
  d.session.projectedPlaces.add(key(inPlace));
  d.session.projectedPlaces.add(key(otherDig));
  assert.equal(d.observedBlock(inDig),null);
  assert.equal(d.worldSnapshot().readCell(inPlace).state,'uncertain');
  bot.emit('chunkColumnLoad',new Vec3(16,0,-16));
  assert.equal(d.session.projectedPlaces.has(key(inDig)),false);
  assert.equal(d.session.projectedPlaces.has(key(inPlace)),false);
  assert.equal(d.observedBlock(inDig)?.state,'stone');
  assert.equal(d.worldSnapshot().readCell(inPlace).state,'known');
  assert.equal(d.session.projectedPlaces.has(key(otherDig)),true);
  bot.emit('chunkColumnUnload',new Vec3(0,0,0));
  assert.equal(d.session.projectedPlaces.has(key(otherDig)),false);

  // SF5: nearbyEntities & droppedItems evaluate distance relative to origin ?? botPos
  bot.entity.position=pos(0.5,64,0.5);
  bot.entities[201]={id:201,name:'cow',type:'animal',isValid:true,position:pos(1.5,64,0.5)};
  bot.entities[202]={id:202,name:'zombie',type:'mob',isValid:true,position:pos(40.5,64,0.5)};
  bot.entities[203]={id:203,name:'item',isValid:true,metadata:{8:1},position:pos(1.5,64,0.5),getDroppedItem:()=>({name:'stone',count:1})};
  bot.entities[204]={id:204,name:'item',isValid:true,metadata:{8:1},position:pos(41.5,64,0.5),getDroppedItem:()=>({name:'diamond',count:1})};
  const remote={x:40,y:64,z:0};
  const remoteEntities=d.nearbyEntities(4,remote);
  assert.deepEqual(remoteEntities.map(e=>e.id),[202,204]);
  assert.equal(remoteEntities[0].distance,0.71);
  const remoteDrops=d.droppedItems(4,remote);
  assert.deepEqual(remoteDrops.map(e=>e.id),[204]);
  assert.equal(remoteDrops[0].distance,1.58);

  // MF7 Bug A: moveInventoryStack requires positive server evidence when isProcessingDest && beforeTo===0 && count===1
  const furnaceWin={
    id:14,type:'minecraft:furnace',inventoryStart:3,inventoryEnd:39,
    slots:Array(39).fill(null),selectedItem:null,
  };
  const coalWire=stack('coal',1);
  furnaceWin.slots[30]={name:'coal',count:1};
  bot._client.emit('open_window',{windowId:14,inventoryType:13,windowTitle:'Furnace'});
  bot.currentWindow=furnaceWin;
  bot.emit('windowOpen',furnaceWin);
  inboundList(bot,{30:coalWire},14,39);
  const scope=d.inventoryWindow(furnaceWin,{...context(),bot,guard:()=>{},wait:p=>p});
  bot.clickWindow=async s=>{
    if (s===30) {
      furnaceWin.selectedItem={name:'coal',count:1};
      furnaceWin.slots[30]=null;
      bot._client.emit('set_slot',{windowId:-1,slot:-1,item:coalWire});
      bot._client.emit('set_slot',{windowId:14,slot:30,item:absent});
    } else if (s===1) {
      furnaceWin.selectedItem=null;
      bot._client.emit('set_slot',{windowId:-1,slot:-1,item:absent});
    }
  };
  await assert.rejects(
    d.moveInventoryStack(scope,30,1,1,{name:'coal',count:1},null),
    err=>err.code==='UNCONFIRMED_EFFECT'
  );

  // Positive transient set_slot(1, coal) -> set_slot(1, absent) confirms immediate single-item burn
  furnaceWin.slots[30]={name:'coal',count:1};
  bot._client.emit('set_slot',{windowId:14,slot:30,item:coalWire});
  bot.clickWindow=async s=>{
    if (s===30) {
      furnaceWin.selectedItem={name:'coal',count:1};
      furnaceWin.slots[30]=null;
      bot._client.emit('set_slot',{windowId:-1,slot:-1,item:coalWire});
      bot._client.emit('set_slot',{windowId:14,slot:30,item:absent});
    } else if (s===1) {
      furnaceWin.selectedItem=null;
      bot._client.emit('set_slot',{windowId:-1,slot:-1,item:absent});
      bot._client.emit('set_slot',{windowId:14,slot:1,item:coalWire});
      bot._client.emit('set_slot',{windowId:14,slot:1,item:absent});
    }
  };
  await d.moveInventoryStack(scope,30,1,1,{name:'coal',count:1},null);
});

test('R2-MF1/R2-MF3/R2-MF4/R2-MF6: dig abort dispatch certainty, activeDigKeys chunk purge, late orphan window cleanup, and processing move witness',async t=>{
  // 1. R2-MF1: mid-dig abort preserves INTERRUPTED + dispatch:'sent' + effects:'unknown'; pre-send abort yields dispatch:'notSent'
  {
    const {bot,d}=await ready(t);
    const digPos=pos(1,64,0);
    bot.cells.set(key(digPos),'stone');
    let digStarted=false;
    const neverDone=new Promise(()=>{});
    bot.dig=()=>{ digStarted=true; return neverDone; };

    const midCtrl=context();
    const midAct=d.digAt(digPos,{...midCtrl,direct:true},()=>{});
    while (!digStarted) await turn();
    midCtrl.cancel();
    await assert.rejects(
      midAct,
      err=>err.code==='INTERRUPTED' && err.details?.dispatch==='sent' && err.details?.effects==='unknown'
    );

    // Pre-send abort before any dispatchInput
    const digPos2=pos(1,64,1);
    bot.cells.set(key(digPos2),'stone');
    const preCtrl1=context();
    const preAct1=d.digAt(digPos2,{...preCtrl1,direct:true},()=>{});
    preCtrl1.cancel();
    await assert.rejects(
      preAct1,
      err=>err.code==='INTERRUPTED' && err.details?.dispatch==='notSent'
    );

    // Pre-send abort inside verifyDig beforeSend (even after lookAt ran)
    const preCtrl2=context();
    await assert.rejects(
      d.digAt(digPos2,{...preCtrl2,direct:true},()=>{ preCtrl2.cancel(); }),
      err=>err.code==='INTERRUPTED' && err.details?.dispatch==='notSent'
    );
  }

  // 2. R2-MF6: chunkColumnLoad mid-dig preserves uncertain for activeDigKeys while purging stale completed projections in same chunk
  {
    const {bot,d}=await ready(t);
    bot.entity.position=pos(18.5,64,1.5);
    const stalePos=pos(17,64,1), activePos=pos(19,64,1);
    bot.cells.set(key(stalePos),'stone');
    bot.cells.set(key(activePos),'stone');
    d.session.projectedPlaces.add(key(stalePos));

    const digGate=Promise.withResolvers();
    let digEntered=false;
    bot.dig=()=>{ digEntered=true; return digGate.promise; };
    const digAct=d.digAt(activePos,{...context(),direct:true,collect:false},()=>{});
    while (!digEntered) await turn();

    assert.equal(d.session.activeDigKeys.get(key(activePos)),1);
    assert.equal(d.worldSnapshot().readCell(activePos).state,'uncertain');
    bot.emit('chunkColumnLoad',new Vec3(16,0,0));
    assert.equal(d.session.projectedPlaces.has(key(stalePos)),false);
    assert.equal(d.verifier.isGeometryUncertain(key(activePos)),true);
    assert.equal(d.worldSnapshot().readCell(activePos).state,'uncertain');
    assert.equal(d.observedBlock(activePos),null);

    blockPacket(bot,activePos,'air');
    digGate.resolve();
    const done=await digAct;
    assert.equal(done.status,'ok');
    assert.equal(d.session.activeDigKeys.size,0);
    assert.equal(d.verifier.isGeometryUncertain(key(activePos)),false);
    assert.equal(d.worldSnapshot().readCell(activePos).state,'known');
  }

  // 3. R2-MF3: abandoned late open_window / open_horse_window + windowOpen closes cleanly instead of leaving bot.currentWindow stuck open
  {
    const {bot,d}=await ready(t);
    const writesBefore=bot.writes.filter(w=>w.type==='close_window').length;
    d.session.abandonedWindowOpen={ epoch:1, expiresAt:Date.now()+2500 };
    d.session.expectingWindowOpen=false;

    const lateWin={
      id:19,type:'minecraft:generic_9x3',inventoryStart:27,inventoryEnd:63,slots:Array(63).fill(null),selectedItem:null,
      close:()=>{
        bot._client.write('close_window',{ windowId:19 });
        bot.currentWindow=null;
        bot.emit('windowClose',lateWin);
      },
    };
    bot._client.emit('open_window',{ windowId:19,inventoryType:2,windowTitle:'Chest' });
    assert.equal(d.session.abandonedWindowOpen,null);
    assert.equal(bot.writes.filter(w=>w.type==='close_window' && w.data.windowId===19).length,1);
    bot.currentWindow=lateWin;
    bot.emit('windowOpen',lateWin);
    assert.equal(bot.currentWindow,null);
    assert.ok(bot.writes.filter(w=>w.type==='close_window').length>writesBefore);

    // Horse open_horse_window packet when abandoned also emits close_window
    d.session.abandonedWindowOpen={ epoch:1, expiresAt:Date.now()+2500 };
    bot._client.emit('open_horse_window',{ windowId:20,nbSlots:17,entityId:50 });
    assert.equal(d.session.abandonedWindowOpen,null);
    assert.equal(bot.writes.some(w=>w.type==='close_window' && w.data.windowId===20),true);
  }

  // 4. R2-MF4: moveInventoryStack processing witness rejects cook ticks on slot 1, rejects unchanged beforeTo>=1, accepts ignition/transient increase
  {
    const {bot,d}=await ready(t);
    const furnaceWin={
      id:15,type:'minecraft:furnace',inventoryStart:3,inventoryEnd:39,
      slots:Array(39).fill(null),selectedItem:null,
    };
    const coal1=stack('coal',1), coal2=stack('coal',2), coal3=stack('coal',3);
    const raw1=stack('raw_iron',1), ingot1=stack('iron_ingot',1);
    bot._client.emit('open_window',{ windowId:15,inventoryType:13,windowTitle:'Furnace' });
    bot.currentWindow=furnaceWin;
    bot.emit('windowOpen',furnaceWin);
    inboundList(bot,{ 1:coal2,30:coal1,31:raw1 },15,39);
    // Already-burning furnace (property 0 > 0)
    bot._client.emit('craft_progress_bar',{ windowId:15,property:0,value:400 });

    const scope=d.inventoryWindow(furnaceWin,{ ...context(),bot,guard:()=>{},wait:p=>p });

    // (a) property===2 cook tick on already-burning furnace does NOT confirm lost fuel to slot 1
    furnaceWin.slots[30]={ name:'coal',count:1 };
    furnaceWin.slots[1]={ name:'coal',count:2 };
    bot.clickWindow=async s=>{
      if (s===30) {
        furnaceWin.selectedItem={ name:'coal',count:1 };
        furnaceWin.slots[30]=null;
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:coal1 });
        bot._client.emit('set_slot',{ windowId:15,slot:30,item:absent });
      } else if (s===1) {
        furnaceWin.selectedItem=null;
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:absent });
        bot._client.emit('craft_progress_bar',{ windowId:15,property:2,value:90 });
      }
    };
    await assert.rejects(
      d.moveInventoryStack(scope,30,1,1,{ name:'coal',count:1 },{ name:'coal',count:2 }),
      err=>err.code==='UNCONFIRMED_EFFECT'
    );

    // (b) beforeTo=2, count=1 with unchanged toCount=2 and no transient increase or ignition fails
    furnaceWin.slots[30]={ name:'coal',count:1 };
    bot._client.emit('set_slot',{ windowId:15,slot:30,item:coal1 });
    bot.clickWindow=async s=>{
      if (s===30) {
        furnaceWin.selectedItem={ name:'coal',count:1 };
        furnaceWin.slots[30]=null;
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:coal1 });
        bot._client.emit('set_slot',{ windowId:15,slot:30,item:absent });
      } else if (s===1) {
        furnaceWin.selectedItem=null;
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:absent });
      }
    };
    await assert.rejects(
      d.moveInventoryStack(scope,30,1,1,{ name:'coal',count:1 },{ name:'coal',count:2 }),
      err=>err.code==='UNCONFIRMED_EFFECT'
    );

    // (c1) valid property===0 fuel ignition passes even when toCount remains 2
    furnaceWin.slots[30]={ name:'coal',count:1 };
    bot._client.emit('set_slot',{ windowId:15,slot:30,item:coal1 });
    bot.clickWindow=async s=>{
      if (s===30) {
        furnaceWin.selectedItem={ name:'coal',count:1 };
        furnaceWin.slots[30]=null;
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:coal1 });
        bot._client.emit('set_slot',{ windowId:15,slot:30,item:absent });
      } else if (s===1) {
        furnaceWin.selectedItem=null;
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:absent });
        bot._client.emit('craft_progress_bar',{ windowId:15,property:0,value:1600 });
      }
    };
    await d.moveInventoryStack(scope,30,1,1,{ name:'coal',count:1 },{ name:'coal',count:2 });

    // (c2) transient increase 2 -> 3 -> 2 passes
    furnaceWin.slots[30]={ name:'coal',count:1 };
    bot._client.emit('set_slot',{ windowId:15,slot:30,item:coal1 });
    bot.clickWindow=async s=>{
      if (s===30) {
        furnaceWin.selectedItem={ name:'coal',count:1 };
        furnaceWin.slots[30]=null;
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:coal1 });
        bot._client.emit('set_slot',{ windowId:15,slot:30,item:absent });
      } else if (s===1) {
        furnaceWin.selectedItem=null;
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:absent });
        bot._client.emit('set_slot',{ windowId:15,slot:1,item:coal3 });
        bot._client.emit('set_slot',{ windowId:15,slot:1,item:coal2 });
      }
    };
    await d.moveInventoryStack(scope,30,1,1,{ name:'coal',count:1 },{ name:'coal',count:2 });

    // Input slot 0 ignores property===2 tick when empty, accepts output slot 2 gain
    furnaceWin.slots[31]={ name:'raw_iron',count:1 };
    bot._client.emit('set_slot',{ windowId:15,slot:31,item:raw1 });
    bot.clickWindow=async s=>{
      if (s===31) {
        furnaceWin.selectedItem={ name:'raw_iron',count:1 };
        furnaceWin.slots[31]=null;
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:raw1 });
        bot._client.emit('set_slot',{ windowId:15,slot:31,item:absent });
      } else if (s===0) {
        furnaceWin.selectedItem=null;
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:absent });
        bot._client.emit('craft_progress_bar',{ windowId:15,property:2,value:120 });
      }
    };
    await assert.rejects(
      d.moveInventoryStack(scope,31,0,1,{ name:'raw_iron',count:1 },null),
      err=>err.code==='UNCONFIRMED_EFFECT'
    );

    furnaceWin.slots[31]={ name:'raw_iron',count:1 };
    bot._client.emit('set_slot',{ windowId:15,slot:31,item:raw1 });
    bot.clickWindow=async s=>{
      if (s===31) {
        furnaceWin.selectedItem={ name:'raw_iron',count:1 };
        furnaceWin.slots[31]=null;
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:raw1 });
        bot._client.emit('set_slot',{ windowId:15,slot:31,item:absent });
      } else if (s===0) {
        furnaceWin.selectedItem=null;
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:absent });
        bot._client.emit('set_slot',{ windowId:15,slot:2,item:ingot1 });
      }
    };
    await d.moveInventoryStack(scope,31,0,1,{ name:'raw_iron',count:1 },null);
  }
});

test('R3-MF3/R3-MF4: closingOrphanWindow survives past expiresAt and moveInventoryStack requires full count witness',async t=>{
  // 1. R3-MF3: once open_window tagged closingOrphanWindow, late windowOpen cleanup still runs after expiresAt passes
  {
    const { bot,d }=await ready(t);
    d.session.abandonedWindowOpen={ epoch:1, expiresAt:Date.now()+2500 };
    d.session.expectingWindowOpen=false;

    let closeCalls=0;
    const lateWin={
      id:25,type:'minecraft:generic_9x3',inventoryStart:27,inventoryEnd:63,slots:Array(63).fill(null),selectedItem:null,
      close:()=>{
        closeCalls++;
        bot._client.write('close_window',{ windowId:25 });
        bot.currentWindow=null;
        bot.emit('windowClose',lateWin);
      },
    };
    bot._client.emit('open_window',{ windowId:25,inventoryType:2,windowTitle:'Chest' });
    assert.equal(d.session.abandonedWindowOpen,null);
    assert.ok(d.session.closingOrphanWindow);
    d.session.closingOrphanWindow.expiresAt=Date.now()-10;

    bot.currentWindow=lateWin;
    bot.emit('windowOpen',lateWin);
    assert.equal(closeCalls,1);
    assert.equal(bot.currentWindow,null);
    assert.equal(d.session.closingOrphanWindow,null);
  }

  // 2. R3-MF4: moving count:4 into empty furnace slot 1 receiving only count:3 without craft_progress_bar rejects
  {
    const { bot,d }=await ready(t);
    const furnaceWin={
      id:16,type:'minecraft:furnace',inventoryStart:3,inventoryEnd:39,
      slots:Array(39).fill(null),selectedItem:null,
    };
    const coal4=stack('coal',4), coal3=stack('coal',3);
    bot._client.emit('open_window',{ windowId:16,inventoryType:13,windowTitle:'Furnace' });
    bot.currentWindow=furnaceWin;
    bot.emit('windowOpen',furnaceWin);
    inboundList(bot,{ 30:coal4 },16,39);

    const scope=d.inventoryWindow(furnaceWin,{ ...context(),bot,guard:()=>{},wait:p=>p });
    furnaceWin.slots[30]={ name:'coal',count:4 };
    bot.clickWindow=async s=>{
      if (s===30) {
        furnaceWin.selectedItem={ name:'coal',count:4 };
        furnaceWin.slots[30]=null;
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:coal4 });
        bot._client.emit('set_slot',{ windowId:16,slot:30,item:absent });
      } else if (s===1) {
        furnaceWin.selectedItem=null;
        furnaceWin.slots[1]={ name:'coal',count:3 };
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:absent });
        bot._client.emit('set_slot',{ windowId:16,slot:1,item:coal3 });
      }
    };
    await assert.rejects(
      d.moveInventoryStack(scope,30,1,4,{ name:'coal',count:4 },null),
      err=>err.code==='UNCONFIRMED_EFFECT'
    );

    // When full count:4 arrives transiently before immediate burn to 3, sawFullDestIncrease confirms
    furnaceWin.slots[30]={ name:'coal',count:4 };
    furnaceWin.slots[1]=null;
    bot._client.emit('set_slot',{ windowId:16,slot:30,item:coal4 });
    bot._client.emit('set_slot',{ windowId:16,slot:1,item:absent });
    bot.clickWindow=async s=>{
      if (s===30) {
        furnaceWin.selectedItem={ name:'coal',count:4 };
        furnaceWin.slots[30]=null;
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:coal4 });
        bot._client.emit('set_slot',{ windowId:16,slot:30,item:absent });
      } else if (s===1) {
        furnaceWin.selectedItem=null;
        furnaceWin.slots[1]={ name:'coal',count:3 };
        bot._client.emit('set_slot',{ windowId:-1,slot:-1,item:absent });
        bot._client.emit('set_slot',{ windowId:16,slot:1,item:coal4 });
        bot._client.emit('set_slot',{ windowId:16,slot:1,item:coal3 });
      }
    };
    await d.moveInventoryStack(scope,30,1,4,{ name:'coal',count:4 },null);
  }
});

test('M1-C: wall-occluded hostile never triggers COMBAT_DEFENSE, foregroundActive gates eat/pickup, and blocked idle_pickup backs off',async t=>{
  t.mock.timers.enable({ apis:['Date'],now:50000 });
  const { bot,d }=await ready(t);
  bot.entity.id=1;
  bot.registry.supportFeature=()=>8;
  // Solid stone wall between bot (0.5,64,0.5) and zombie (2.5,64,0.5)
  armFixture(bot);
  for (let y=64; y<=66; y++) bot.cells.set(key(pos(1,y,0)),'stone');

  const reflexes=[];
  d.on('reflex',r=>reflexes.push(r));

  // Spawn zombie on a non-losDue tick (immediately after initial losScan at 50000)
  bot.emit('physicsTick');
  assert.equal(reflexes.length,0);

  bot.entities[501]={ id:501,name:'zombie',type:'mob',position:pos(2.5,64,0.5),width:0.6,height:1.95 };
  t.mock.timers.tick(50);
  bot.emit('physicsTick');
  assert.equal(reflexes.filter(r=>r.tier===30).length,0,'wall-occluded hostile must not trigger COMBAT_DEFENSE');

  // If that zombie actually lands a hit (recent attacker), defense engages bypassing occlusion (MC damage_event encodes id + 1).
  bot._client.emit('damage_event',{ entityId:1,sourceTypeId:4,sourceCauseId:502,sourceDirectId:502 });
  assert.equal(reflexes.some(r=>r.tier===30 && r.targetId===501),true);

  // Foreground reservation during RPC gap suppresses non-urgent eating & tier-60 pickup.
  bot.entities={}; d.session.attackers.clear(); reflexes.length=0;
  let fgActive=true;
  d.setAutonomyStack(d.autonomy,d.stopLatch,{ isForegroundActive:()=>fgActive });
  localItem(bot,'cooked_beef',2); slot(bot,36,stack('cooked_beef',2));
  d.recordForegroundAnchor({ targetPos:pos(1,64,0),itemNames:new Set(['cobblestone']) });
  bot.entities[601]={ id:601,name:'item',metadata:{ 8:1 },position:pos(2.5,64,0.5),width:0.25,height:0.25,getDroppedItem:()=>({ name:'cobblestone',count:1 }) };
  bot.food=14; bot.health=18;
  t.mock.timers.tick(300);
  bot.emit('physicsTick');
  assert.equal(reflexes.length,0);

  // Urgent eating (food <= 6) still preempts foreground gap.
  bot.food=5;
  t.mock.timers.tick(50);
  bot.emit('physicsTick');
  assert.equal(reflexes.at(-1)?.tier,40);
  assert.equal(reflexes.at(-1)?.urgent,true);

  // The work-attributed stack is pursued when foreground work ends. A blocked approach is backed off.
  fgActive=false; bot.food=20; bot.health=20; reflexes.length=0;
  t.mock.timers.tick(10500);
  d.recordForegroundAnchor({ targetPos:pos(2,64,0),itemNames:new Set(['cobblestone']) });
  bot.emit('physicsTick');
  assert.equal(reflexes.length,1);
  assert.equal(reflexes[0].id,'mc.move');
  assert.equal(reflexes[0].args.range,undefined);

  d.recordReflexOutcome({ ...reflexes[0],status:'blocked',reason:'no_path',now:Date.now() });
  t.mock.timers.tick(1500);
  bot.emit('physicsTick');
  assert.equal(reflexes.length,1);

  t.mock.timers.tick(4500);
  bot.emit('physicsTick');
  assert.equal(reflexes.length,2);
});

test('M1-C: v5Move target_gone distinguishes collected drop, digAt collects multiple drops and attributes early drops, and attackEntity auto-equips sweep-safe weapon & restores hand',async t=>{
  // 1. v5Move item target_gone after collect packet -> ok/collected
  {
    const { bot,d,body }=await readyAdapter(t);
    bot.entity.id=1; bot.registry.supportFeature=()=>8;
    bot.entities[801]={ id:801,name:'item',metadata:{ 8:1 },position:pos(1.2,64,0.5),width:0.25,height:0.25,getDroppedItem:()=>({ name:'oak_log',count:1 }) };
    d.runNavigation=async()=>{
      bot._client.emit('collect',{ collectedEntityId:801,collectorEntityId:1,pickupItemCount:1 });
      slot(bot,36,stack('oak_log',1));
      delete bot.entities[801];
      return { reached:false,reason:'target_gone',pos:{ x:bot.entity.position.x,y:bot.entity.position.y,z:bot.entity.position.z },edits:{ broken:0,placed:0 } };
    };
    const r=await body.execute('mc.move',{ entityId:801,route:'safe' },context());
    assert.equal(r.status,'ok');
    assert.equal(r.reached,true);
    assert.equal(r.collected,true);
    assert.equal(r.reason,'collected');
  }

  // 2. Provisional foreground anchor attributes drop packet fired before verifyDig resolves, and multi-drop pickup collects both drops.
  {
    const { bot,d }=await ready(t,{ digConfirmTimeoutMs:50 });
    bot.entity.id=1; bot.registry.supportFeature=()=>8;
    const p=pos(1,64,0);
    bot.cells.set(key(p),'oak_log');
    bot.dig=async()=>{
      bot.entities[901]={ id:901,name:'item',metadata:{ 8:1 },position:pos(2.1,64,0.5),width:0.25,height:0.25,getDroppedItem:()=>({ name:'oak_log',count:1 }) };
      bot.emit('entitySpawn',bot.entities[901]);
      bot.entities[902]={ id:902,name:'item',metadata:{ 8:1 },position:pos(3.8,64,0.5),width:0.25,height:0.25,getDroppedItem:()=>({ name:'oak_log',count:1 }) };
      bot.emit('entitySpawn',bot.entities[902]);
      assert.equal(d.session.attributedDrops.has(901),true);
      blockPacket(bot,p,'air');
    };
    let picks=0;
    d.runNavigation=async goal=>{
      assert.equal(goal.kind,'pickup');
      picks++;
      const target=goal.directTarget();
      bot.entity.position=pos(target.x,target.y,target.z);
      for (const id of [901,902]) {
        const e=bot.entities[id];
        if (e && bot.entity.position.distanceTo(e.position)<1) {
          delete bot.entities[id];
          const cur=d.authoritativeCount('oak_log');
          slot(bot,9,stack('oak_log',cur+1));
        }
      }
      return { reached:true,pos:{ x:bot.entity.position.x,y:bot.entity.position.y,z:bot.entity.position.z },edits:{ broken:0,placed:0 } };
    };
    const res=await d.digAt(p,{ ...context(),collect:true },()=>{});
    assert.equal(res.status,'ok');
    assert.equal(res.obtained,2);
    assert.ok(picks>=1);
    assert.equal(res.uncollected,undefined);
  }

  // 3. attackEntity chooses diamond_sword when clear, iron_axe when player is in sweep range, and restores previous pickaxe in finally.
  {
    const { bot,d }=await ready(t);
    bot.entity.id=1;
    bot.quickBarSlot=0;
    bot.registry.items[100]={ id:100,name:'diamond_sword',diggable:false };
    bot.registry.itemsByName.diamond_sword=bot.registry.items[100];
    bot.registry.items[101]={ id:101,name:'iron_axe',diggable:true };
    bot.registry.itemsByName.iron_axe=bot.registry.items[101];
    bot.heldItem=localItem(bot,'iron_pickaxe',1,36);
    bot.inventory.slots[37]=Object.assign(localItem(bot,'iron_pickaxe',1,37),{ type:100,name:'diamond_sword' });
    bot.inventory.slots[38]=Object.assign(localItem(bot,'iron_pickaxe',1,38),{ type:101,name:'iron_axe' });
    slot(bot,36,stack('iron_pickaxe',1));
    slot(bot,37,{ present:true,itemId:100,itemCount:1 });
    slot(bot,38,{ present:true,itemId:101,itemCount:1 });
    const equippedLog=[];
    bot.equip=(item,dest)=>{
      assert.equal(dest,'hand');
      equippedLog.push(item.name);
      bot.quickBarSlot=item.slot-36;
      bot.heldItem=item;
    };
    bot.entities[950]={ id:950,name:'zombie',type:'mob',position:pos(2,64,0.5),width:0.6,height:1.95 };
    const attackWeapons=[];
    bot.attack=()=>{
      attackWeapons.push(bot.heldItem?.name);
      bot._client.emit('entity_status',{ entityId:950,entityStatus:3 });
      delete bot.entities[950];
    };
    const clearRes=await d.attackEntity({ entityId:950,maxHits:1 },context());
    assert.equal(clearRes.status,'ok');
    assert.deepEqual(attackWeapons,['diamond_sword']);
    assert.equal(bot.heldItem?.name,'iron_pickaxe');
    assert.equal(bot.quickBarSlot,0);

    // Now place a bystander player near target -> avoids sword sweep by equipping iron_axe and restores pickaxe!
    bot.entities[951]={ id:951,name:'zombie',type:'mob',position:pos(2,64,0.5),width:0.6,height:1.95 };
    bot.entities[952]={ id:952,name:'player',type:'player',username:'Alex',position:pos(2.2,64,1.2),width:0.6,height:1.8 };
    attackWeapons.length=0;
    bot.attack=()=>{
      attackWeapons.push(bot.heldItem?.name);
      bot._client.emit('entity_status',{ entityId:951,entityStatus:3 });
      delete bot.entities[951];
    };
    const sweepSafeRes=await d.attackEntity({ entityId:951,maxHits:1 },context());
    assert.equal(sweepSafeRes.status,'ok');
    assert.deepEqual(attackWeapons,['iron_axe']);
    assert.equal(bot.heldItem?.name,'iron_pickaxe');
    assert.ok(equippedLog.includes('iron_axe'));
  }

  // 4. P2-6: attackEntity with initially empty hand equips weapon for combat and restores empty hand slot in finally
  {
    const { bot,d }=await ready(t);
    bot.entity.id=1;
    bot.quickBarSlot=0;
    bot.heldItem=null;
    bot.registry.items[100]={ id:100,name:'diamond_sword',diggable:false };
    bot.registry.itemsByName.diamond_sword=bot.registry.items[100];
    bot.inventory.slots[37]=Object.assign(localItem(bot,'iron_pickaxe',1,37),{ type:100,name:'diamond_sword' });
    slot(bot,36,{ present:false });
    slot(bot,37,{ present:true,itemId:100,itemCount:1 });
    bot.equip=(item,dest)=>{
      assert.equal(dest,'hand');
      bot.quickBarSlot=item.slot-36;
      bot.heldItem=item;
    };
    bot.entities[960]={ id:960,name:'zombie',type:'mob',position:pos(2,64,0.5),width:0.6,height:1.95 };
    const attackWeapons=[];
    bot.attack=()=>{
      attackWeapons.push(bot.heldItem?.name);
      bot._client.emit('entity_status',{ entityId:960,entityStatus:3 });
      delete bot.entities[960];
    };
    const emptyHandRes=await d.attackEntity({ entityId:960,maxHits:1 },context());
    assert.equal(emptyHandRes.status,'ok');
    assert.deepEqual(attackWeapons,['diamond_sword']);
    assert.equal(bot.quickBarSlot,0);
    assert.equal(bot.heldItem,null);
    assert.equal(bot.writes.some(w=>w.type==='held_item_slot' && w.data.slotId===0),true);
  }
});

const mcData = createRequire(import.meta.url)('minecraft-data')('1.20.1');
const origMcSupportFeature = mcData.supportFeature.bind(mcData);
async function readyFull(t, withAdapter = false) {
  mcData.supportFeature = origMcSupportFeature;
  const bot = fixtureBot();
  bot.registry = Object.assign(Object.create(mcData), { supportFeature: origMcSupportFeature });
  const origBlockAt = bot.blockAt.bind(bot);
  bot.blockAt = (p) => {
    const k = key(p), name = bot.cells.has(k) ? bot.cells.get(k) : (p.y < 64 ? 'stone' : 'air');
    if (name === null) return null;
    const def = mcData.blocksByName[name] ?? origBlockAt(p);
    return {
      name,
      type: def.id,
      stateId: def.defaultState ?? def.id,
      position: p,
      boundingBox: def.boundingBox ?? (name === 'air' || name === 'water' ? 'empty' : 'block'),
    };
  };
  const d = createMineflayerDriver(profile, { resolveEndpoint: async () => endpoint, createBotImpl: () => bot, loadPathfinder() {} });
  t.after(() => d.disconnect());
  const body = withAdapter ? new MineflayerAdapter({ createDriver: () => d }) : null;
  if (body) await body.connect('local', 1);
  else await d.connect(1);
  contents(bot);
  bot.emit('spawn');
  await (body ?? d).waitForSpawn(1);
  return { bot, d, body };
}

test('W2B: client error logs are bounded <=256 chars and propagate socket errors; multi_block_change patches sections and filters mutation LOS floor', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.tick(1000);
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.map(String).join(' ')));

  const { bot, d } = await readyFull(t);
  bot.entity.id = 1;

  // Bounded _client.on('error') warning <=256 chars and does not swallow bot error propagation
  const hugeMsg = 'declare_recipes payload ' + 'A'.repeat(1024);
  bot._client.emit('error', new Error(hugeMsg));
  assert.ok(warnings.length >= 1);
  assert.ok(warnings.at(-1).length <= 256, `warning exceeded 256 chars: ${warnings.at(-1).length}`);

  const botErrors = [];
  d.on('error', (err) => botErrors.push(err));
  bot._client.emit('error', new Error('socket_reset'));
  assert.ok(warnings.at(-1).includes('socket_reset'));

  // Incremental multi_block_change calls worldQuery.sectionIndex.patchSectionBatch instead of dropping section
  let patchCalls = 0;
  const origPatch = d.worldQuery.sectionIndex.patchSectionBatch.bind(d.worldQuery.sectionIndex);
  d.worldQuery.sectionIndex.patchSectionBatch = (...args) => {
    patchCalls++;
    return origPatch(...args);
  };
  const oakId = mcData.blocksByName.oak_planks.defaultState;
  const rec = Number((BigInt(oakId) << 12n) | (1n << 8n) | (2n << 4n) | 3n);
  bot._client.emit('multi_block_change', { chunkCoordinates: { x: 0, y: 4, z: 0 }, records: [rec] });
  assert.equal(patchCalls, 1);

  // Near-world mutation filter: <=26m & <=2 chunks update lastNearWorldMutationAt; far edits do not
  d.session.lastNearWorldMutationAt = 0;
  bot._client.emit('block_change', { location: pos(40, 64, 0), type: mcData.blocksByName.stone.defaultState });
  assert.equal(d.session.lastNearWorldMutationAt, 0);
  bot._client.emit('chunkColumnLoad', pos(160, 0, 0));
  assert.equal(d.session.lastNearWorldMutationAt, 0);

  bot._client.emit('block_change', { location: pos(10, 64, 0), type: mcData.blocksByName.stone.defaultState });
  assert.ok(d.session.lastNearWorldMutationAt > 0);
  const mutAt1 = d.session.lastNearWorldMutationAt;

  // 0 hostiles within 24m -> skips LOS scan (lastLosScanAt stays 0)
  d.session.lastLosScanAt = 0;
  bot.emit('physicsTick');
  assert.equal(d.session.lastLosScanAt, 0);

  // With hostile within 24m, LOS scan enforces 150ms floor unless damage bypasses it
  bot.entities[50] = { id: 50, name: 'skeleton', type: 'mob', position: pos(8, 64, 0.5), width: 0.6, height: 1.99, isValid: true };
  t.mock.timers.tick(50);
  bot._client.emit('block_change', { location: pos(4, 64, 0), type: mcData.blocksByName.air.defaultState });
  bot.emit('physicsTick');
  const firstScan = d.session.lastLosScanAt;
  assert.ok(firstScan >= mutAt1);

  t.mock.timers.tick(50); // <150ms floor -> new mutation does not rescan LOS yet
  bot._client.emit('block_change', { location: pos(4, 65, 0), type: mcData.blocksByName.air.defaultState });
  bot.emit('physicsTick');
  assert.equal(d.session.lastLosScanAt, firstScan);

  t.mock.timers.tick(10);
  bot.health = 16;
  bot.emit('health'); // health drop updates lastDamageEventAt and bypasses 150ms LOS floor
  bot._client.emit('damage_event', { entityId: 1 });
  bot.emit('physicsTick');
  assert.ok(d.session.lastLosScanAt > firstScan);
});

test('W2B: urgent eating ignores pending/dig/shieldRaised, planTacticalDefense drives shield/armor/fight-first, and express(wave) swings arm', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.tick(1000);
  const { bot, d, body } = await readyFull(t, true);
  bot.entity.id = 1;

  const reflexes = [];
  d.on('reflex', (r) => reflexes.push(r));

  const beefId = mcData.itemsByName.cooked_beef.id;
  bot.inventory.slots[36] = { name: 'cooked_beef', count: 2, slot: 36, type: beefId };
  slot(bot, 36, { present: true, itemId: beefId, itemCount: 2 });
  bot.food = 6;
  bot.health = 18;
  d.pending.add(Promise.resolve());
  bot.targetDigBlock = { position: pos(1, 64, 0) };
  d.session.shieldRaised = true;
  bot.emit('physicsTick');
  d.pending.clear();
  bot.targetDigBlock = null;
  d.session.shieldRaised = false;
  assert.ok(reflexes.some((r) => r.tier === 40 && r.id === 'mc.use' && r.urgent === true));

  // A healthy skeleton encounter stays mobile; a lethal projectile triggers the emergency shield.
  bot.food = 20;
  armFixture(bot,37);
  reflexes.length = 0;
  const shieldId = mcData.itemsByName.shield.id;
  bot.inventory.slots[45] = { name: 'shield', count: 1, slot: 45, type: shieldId };
  slot(bot, 45, { present: true, itemId: shieldId, itemCount: 1 });
  bot.entities[60] = { id: 60, name: 'skeleton', type: 'mob', position: pos(8, 64, 0.5), width: 0.6, height: 1.99, isValid: true };
  t.mock.timers.tick(2000);
  bot.emit('physicsTick');
  const engageProp = reflexes.find((r) => r.tier === 30 && r.id === 'mc.attack');
  assert.ok(engageProp, 'expected ranged_rush COMBAT_DEFENSE against visible skeleton with no incoming projectile');
  assert.equal(engageProp.args.mode, 'auto');

  reflexes.length = 0;
  d.session._combatEpisodeStore.reset(Date.now());
  bot.entities[61] = { id: 61, name: 'arrow', type: 'projectile', position: pos(5, 65, 3.5), velocity: pos(-1.2, 0, 0), shooterId: 60, isValid: true };
  t.mock.timers.tick(2000);
  bot.emit('physicsTick');
  assert.equal(reflexes.some(r=>r.tier===20 && r.reason==='projectile'),false,
    JSON.stringify(reflexes.map(({tier,id,reason})=>({tier,id,reason}))));
  const applyPlan=d._applyDefensePlan.bind(d), shieldCandidates=[];
  t.mock.method(d,'_applyDefensePlan',(add,s,b,plan,info)=>applyPlan((tier,id,args,extra)=>{
    if (plan.action==='shield_block') shieldCandidates.push({tier,id,args});
    add(tier,id,args,extra);
  },s,b,plan,info));
  bot.health=4;
  bot.entities[61].position=pos(1.6,64.9,.5);
  bot.emit('physicsTick');
  const shieldProp = reflexes.find((r) => r.tier === 20 && r.id === 'mc.use');
  assert.ok(shieldProp, 'expected shield_block against a lethal arrow');
  assert.deepEqual(shieldCandidates,[{tier:20,id:'mc.use',args:shieldProp.args}]);
  assert.deepEqual([shieldProp.args.via,shieldProp.args.hand,shieldProp.args.gesture],['held','off','hold']);
  assert.deepEqual(shieldProp.args.aim,{point:{x:1.6,y:64.9,z:.5}});

  d.session.shieldRaised = true;
  t.mock.timers.tick(200);
  d.session.shieldRaised = false; // updates lastShieldBlockEndAt
  reflexes.length = 0;
  t.mock.timers.tick(50);
  bot.emit('physicsTick');
  assert.equal(reflexes.some((r) => r.tier === 20 && r.id === 'mc.use'), false);

  // Calm idle equip_armor: chest -> torso (restore health and advance past damage window)
  delete bot.entities[60];
  delete bot.entities[61];
  bot.health = 20;
  reflexes.length = 0;
  const chestId = mcData.itemsByName.diamond_chestplate.id;
  bot.inventory.slots[10] = { name: 'diamond_chestplate', count: 1, slot: 10, type: chestId };
  slot(bot, 10, { present: true, itemId: chestId, itemCount: 1 });
  t.mock.timers.tick(10000);
  bot.emit('physicsTick');
  const armorProp = reflexes.find((r) => r.tier === 40 && r.id === 'mc.equip');
  assert.ok(armorProp, `expected calm armor upgrade proposal, got: ${JSON.stringify(reflexes.map((r) => ({ tier: r.tier, id: r.id, args: r.args })))}`);
  assert.equal(armorProp.args.destination, 'torso');

  // A calm creeper starts a full encounter, not an automatic retreat.
  slot(bot, 10, { present: false });
  bot.inventory.slots[10] = null;
  reflexes.length = 0;
  bot.entities[61] = { id: 61, name: 'creeper', type: 'mob', position: pos(4.2, 64, 0.5), width: 0.6, height: 1.7, isValid: true };
  t.mock.timers.tick(2000);
  bot.emit('physicsTick');
  const fight=reflexes.find(r=>r.tier===30 && r.id==='mc.attack');
  assert.ok(fight);
  assert.deepEqual([fight.targetId,fight.args.maxHits,fight.args.timeoutMs],[61,12,8000]);
  assert.equal(reflexes.some(r=>r.tier===20),false);

  // express('wave') emits arm_animation
  const exp = await d.express('wave', { entityId: 99 }, context());
  assert.equal(exp, true);
  assert.equal(bot.writes.some((w) => w.type === 'arm_animation'), true);
});

test('W2B: trapped drowning proposes VITAL_ESCAPE breach dig when breakable and emits throttled vital_trapped when halted or unbreakable', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.tick(1000);
  const { bot, d, body } = await readyFull(t, true);
  bot.entity.id = 1;
  const stopLatch = new StopLatch();
  const stackInst = new AutonomyStack({ epoch: 1, stopLatch });
  body.bindAutonomyStack(stackInst, stopLatch);

  // Build enclosed underwater cell at (0,64,0)-(0,65,0) with stone ceiling at (0,66,0)
  bot.cells.set('0,64,0', 'water');
  bot.cells.set('0,65,0', 'water');
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    bot.cells.set(`${dx},64,${dz}`, 'stone');
    bot.cells.set(`${dx},65,${dz}`, 'stone');
  }
  bot.cells.set('0,66,0', 'stone');
  const pickId = mcData.itemsByName.wooden_pickaxe.id;
  bot.inventory.slots[36] = { name: 'wooden_pickaxe', count: 1, slot: 36, type: pickId };
  slot(bot, 36, { present: true, itemId: pickId, itemCount: 1 });

  const reflexes = [];
  const trapped = [];
  d.on('reflex', (r) => reflexes.push(r));
  body.on('vital_trapped', (ev) => trapped.push(ev));

  bot.oxygenLevel = 10;
  bot.emit('breath');
  const breach = reflexes.find((r) => r.tier === 10 && r.id === 'mc.dig');
  assert.ok(breach, 'expected VITAL_ESCAPE breach dig on trapped drowning');
  assert.deepEqual(breach.args.pos, { x: 0, y: 66, z: 0 });
  assert.equal(breach.args.autoApproach, false);
  assert.equal(breach.args.collect, false);

  // Unbreakable bedrock encasement -> emits vital_trapped (throttled on immediate repeat)
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    bot.cells.set(`${dx},65,${dz}`, 'bedrock');
  }
  bot.cells.set('0,66,0', 'bedrock');
  t.mock.timers.tick(500);
  bot.emit('breath');
  assert.equal(trapped.length, 1);
  assert.equal(trapped[0].hazard, 'drowning');
  t.mock.timers.tick(50);
  bot.emit('breath');
  assert.equal(trapped.length, 1, 'vital_trapped should be throttled');

  // Halted stopLatch with breakable ceiling also emits vital_trapped instead of breach dig
  bot.cells.set('0,66,0', 'stone');
  stopLatch.stop(Date.now());
  t.mock.timers.tick(5000);
  bot.emit('breath');
  assert.equal(trapped.length, 2);
});

test('W2B: snapshot exposes bedWorks/isSleeping/decoded drops, equip uses atomic mode=2 swap & variantKey, withPinnedWindowClick clears lastDigTime, and releaseControlKeys aborts dig', async (t) => {
  const { bot, d } = await readyFull(t);
  bot.entity.id = 1;
  bot.isSleeping = true;
  bot.entities[77] = {
    id: 77,
    name: 'item',
    type: 'object',
    position: pos(1.5, 64, 0.5),
    metadata: { 8: { present: true } },
    getDroppedItem: () => ({ name: 'cobblestone', count: 3 }),
  };
  const snap = d.snapshot();
  assert.equal(snap.bedWorks, true);
  assert.equal(snap.isSleeping, true);
  const dropSnap = snap.nearby.find((n) => n.id === 77);
  assert.equal(dropSnap.item, 'cobblestone');
  assert.equal(dropSnap.count, 3);

  d.session.excludedDropIds.add(77);
  assert.equal(d.snapshot().nearby.some((n) => n.id === 77), false);

  // Atomic mode=2 storage -> hand equip + itemVariantKey distinction
  const pickId = mcData.itemsByName.diamond_pickaxe.id;
  const nbtA = { type: 'compound', name: '', value: { display: { type: 'compound', value: { Name: { type: 'string', value: 'A' } } } } };
  const nbtB = { type: 'compound', name: '', value: { display: { type: 'compound', value: { Name: { type: 'string', value: 'B' } } } } };
  bot.inventory.slots[36] = { name: 'diamond_pickaxe', count: 1, slot: 36, type: pickId, nbt: nbtA };
  bot.inventory.slots[12] = { name: 'diamond_pickaxe', count: 1, slot: 12, type: pickId, nbt: nbtB };
  bot.heldItem = bot.inventory.slots[36];
  bot.quickBarSlot = 0;
  inboundList(bot, {
    36: { present: true, itemId: pickId, itemCount: 1, nbtData: nbtA },
    12: { present: true, itemId: pickId, itemCount: 1, nbtData: nbtB },
  });

  const windowClicks = [];
  let sawLastDigTimeDuringClick = null;
  bot.lastDigTime = Date.now();
  bot.clickWindow = async (slotIdx, button, mode) => {
    windowClicks.push({ slotIdx, button, mode });
    sawLastDigTimeDuringClick = bot.lastDigTime;
    if (mode === 2 && slotIdx === 12 && button === 0) {
      bot.inventory.slots[36] = { name: 'diamond_pickaxe', count: 1, slot: 36, type: pickId, nbt: nbtB };
      bot.inventory.slots[12] = { name: 'diamond_pickaxe', count: 1, slot: 12, type: pickId, nbt: nbtA };
      bot.heldItem = bot.inventory.slots[36];
      slot(bot, 36, { present: true, itemId: pickId, itemCount: 1, nbtData: nbtB });
      slot(bot, 12, { present: true, itemId: pickId, itemCount: 1, nbtData: nbtA });
    }
  };
  const eqRes = await d.equipItem({ slot: 12, destination: 'hand' }, context());
  assert.equal(eqRes.status, 'ok');
  assert.deepEqual(windowClicks, [{ slotIdx: 12, button: 0, mode: 2 }]);

  // withPinnedWindowClick zeroes recent lastDigTime during click and restores it (tested via real v5Drop)
  const stoneId = mcData.itemsByName.stone.id;
  bot.inventory.slots[37] = { name: 'stone', count: 2, slot: 37, type: stoneId };
  slot(bot, 37, { present: true, itemId: stoneId, itemCount: 2 });
  bot.lastDigTime = Date.now();
  const prevClick = bot.clickWindow;
  bot.clickWindow = async (slotIdx, button, mode) => {
    sawLastDigTimeDuringClick = bot.lastDigTime;
    if (slotIdx === 37 && mode === 4 && button === 0) {
      bot.inventory.slots[37] = { name: 'stone', count: 1, slot: 37, type: stoneId };
      slot(bot, 37, { present: true, itemId: stoneId, itemCount: 1 });
      bot.entities[78] = {
        id: 78,
        name: 'item',
        type: 'object',
        position: pos(1.8, 64, 0.5),
        metadata: { 8: { present: true } },
        getDroppedItem: () => ({ name: 'stone', count: 1 }),
      };
      bot.emit('entitySpawn', bot.entities[78]);
      return;
    }
    return prevClick(slotIdx, button, mode);
  };
  const dropRes = await d.v5Drop({ slot: 37, item: 'stone', count: 1 }, context());
  assert.equal(dropRes.status, 'ok');
  assert.equal(sawLastDigTimeDuringClick, 0);
  assert.ok(bot.lastDigTime > 0);

  // releaseControlKeys({ abortDig: true }) invokes bot.stopDigging() when digging
  let stoppedDigs = 0;
  bot.targetDigBlock = { position: pos(1, 64, 0) };
  bot.stopDigging = () => { stoppedDigs++; bot.targetDigBlock = null; };
  await d.releaseControlKeys({ abortDig: true });
  assert.equal(stoppedDigs, 1);
});

test('W2B: v5Move clears stale shieldRaised, skips unused stock sync, and keeps abort pre-mutation clean', async (t) => {
  const { bot, d } = await ready(t);
  bot.entity.id = 1;
  let deactivated = 0;
  bot.deactivateItem = () => { deactivated++; bot.usingHeldItem = false; };
  d.session.shieldRaised = true;
  bot.usingHeldItem = true;

  // Box bot inside solid walls -> dry move blocked with dispatch: 'notSent', wholeCallNotSent: true, effects: 'confirmed'
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    bot.cells.set(`${dx},64,${dz}`, 'stone');
    bot.cells.set(`${dx},65,${dz}`, 'stone');
  }
  const dryBlocked = await d.v5Move({ to: pos(3, 64, 0), route: 'safe', timeoutMs: 120 }, context());
  assert.equal(dryBlocked.status, 'blocked');
  assert.equal(dryBlocked.dispatch, 'notSent');
  assert.equal(dryBlocked.wholeCallNotSent, true);
  assert.equal(dryBlocked.effects, 'confirmed');
  assert.equal(deactivated, 1);
  assert.equal(d.session.shieldRaised, false);

  // A positive placement budget alone must not stall a dry search.
  let synced = 0;
  bot._syncWindow = async () => {
    synced++;
    localItem(bot, 'cobblestone', 8, 36);
    contents(bot, { 36: stack('cobblestone', 8) });
  };
  d.ledger.inventoryStateStale = true;
  const wildMove = await d.v5Move({ to: pos(3, 64, 0), route: 'wilderness', maxPlace: 2, timeoutMs: 80 }, context());
  assert.equal(synced, 0);
  assert.equal(wildMove.status, 'blocked');
  assert.equal(wildMove.dispatch, 'notSent');

  // Cancelling a dry move does not falsely mark _mutated as mutated
  const ac = new AbortController();
  const movePromise = d.v5Move({ to: pos(3, 64, 0), route: 'safe', timeoutMs: 200 }, { epoch: 1, signal: ac.signal, guard: () => ac.signal.throwIfAborted() });
  ac.abort();
  await assert.rejects(movePromise, (err) => err?.code === 'INTERRUPTED' && err?.details?.effects !== 'unknown');
});

test('R1F-4 P1-5: owner-scoped prepared reservation lets Executor.pillar succeed without zone_denied while keeping foreign/uncertain cells fenced', async (t) => {
  const { Executor, routeSpec } = await import('../../dist/body/navigation/index.js');
  const { bot, d } = await readyFull(t);
  bot.entity.id = 1;
  bot.entity.position = pos(0.5, 64, 0.5);
  bot.entity.onGround = true;
  bot.look = (yaw, pitch) => { bot.entity.yaw = yaw; bot.entity.pitch = pitch; };
  bot.lookAt = () => {};

  const cobbleId = mcData.itemsByName.cobblestone.id;
  const cobbleStateId = mcData.blocksByName.cobblestone.defaultState;
  bot.inventory.slots[36] = { name: 'cobblestone', count: 2, slot: 36, type: cobbleId };
  bot.heldItem = bot.inventory.slots[36];
  bot.quickBarSlot = 0;
  slot(bot, 36, { present: true, itemId: cobbleId, itemCount: 2 });

  const origSetControl = bot.setControlState.bind(bot);
  bot.setControlState = (k, on) => {
    origSetControl(k, on);
    if (k === 'jump' && on) {
      queueMicrotask(() => {
        bot.entity.position = pos(0.5, 65.05, 0.5);
        bot.entity.onGround = false;
        bot.emit('physicsTick');
      });
    }
  };
  let placeCalls = 0;
  bot._genericPlace = (support, normal) => {
    placeCalls++;
    assert.equal(key(support.position), '0,63,0');
    assert.deepEqual([normal.x, normal.y, normal.z], [0, 1, 0]);
    bot.cells.set('0,64,0', 'cobblestone');
    bot.inventory.slots[36].count = 1;
    bot._client.emit('block_change', { location: pos(0, 64, 0), type: cobbleStateId });
    slot(bot, 36, { present: true, itemId: cobbleId, itemCount: 1 });
  };

  // Verify owner-scoped uncertainty semantics directly before running Executor.pillar
  const ctx = context();
  const op = { bot, guard: ctx.guard, signal: ctx.signal, wait: (p) => p, epoch: 1 };
  const host = d._navigationHost(op);
  const ownedPacket = { pos: { x: 0, y: 64, z: 0 }, block: 'cobblestone', epoch: 1 };
  const foreignPacket = { pos: { x: 0, y: 64, z: 0 }, block: 'cobblestone', epoch: 1 };
  d.prepared = { packet: ownedPacket, cells: [{ x: 0, y: 64, z: 0 }] };
  assert.equal(host.terrain.at({ x: 0, y: 64, z: 0 }).fenced, true);
  assert.equal(host.terrainForPrepared(ownedPacket).at({ x: 0, y: 64, z: 0 }).fenced, false);
  assert.equal(host.terrainForPrepared(foreignPacket).at({ x: 0, y: 64, z: 0 }).fenced, true);
  // Verifier uncertainty, projectedPlaces, and pendingDoors stay fenced even for own packet
  d.verifier.uncertainCells.add('0,64,0');
  assert.equal(host.terrainForPrepared(ownedPacket).at({ x: 0, y: 64, z: 0 }).fenced, true);
  d.verifier.uncertainCells.delete('0,64,0');
  d.session.projectedPlaces.add('0,64,0');
  assert.equal(host.terrainForPrepared(ownedPacket).at({ x: 0, y: 64, z: 0 }).fenced, true);
  d.session.projectedPlaces.delete('0,64,0');
  d.session.navigationMemory.markDoor({ x: 0, y: 64, z: 0 }, 'oak_door');
  assert.equal(host.terrainForPrepared(ownedPacket).at({ x: 0, y: 64, z: 0 }).fenced, true);
  d.session.navigationMemory.resolveDoor({ x: 0, y: 64, z: 0 });
  d.prepared = null;

  // Real MineflayerDriver + Executor.pillar() with preparePlacement must NOT self-reject with zone_denied
  const edits = { broken: 0, placed: 0, opened: 0 };
  const ex = new Executor(host, routeSpec('wilderness'), { ...ctx, dimension: 'overworld', deadlineMs: performance.now() + 5000 }, edits);
  await ex.pillar({ x: 0, y: 64, z: 0 }, 'cobblestone');
  assert.equal(edits.placed, 1);
  assert.equal(placeCalls, 1);
  assert.equal(d.authoritativeCount('cobblestone'), 1);
});

test('R1F-4 P1-6: prepareJumpPlacement honors explicit hopper support/normal, never clicks floor below, and throws OUT_OF_REACH if face is unhittable airborne', async (t) => {
  const { bot, d } = await readyFull(t);
  bot.entity.id = 1;
  bot.entity.position = pos(0.5, 64, 0.5);
  bot.entity.onGround = true;
  bot.look = (yaw, pitch) => { bot.entity.yaw = yaw; bot.entity.pitch = pitch; };
  bot.lookAt = () => {};

  // Floor below placePos=(1,65,0) is solid stone at (1,64,0); requested east hopper support is (2,65,0) with normal (-1,0,0)
  bot.cells.set('1,64,0', 'stone');
  bot.cells.set('2,65,0', 'stone');
  const placePos = { x: 1, y: 65, z: 0 };
  const targetPos = { x: 2, y: 65, z: 0 };
  const reqNormal = { x: -1, y: 0, z: 0 };
  const spec = compilePlacementSpec(d.terrain(), { pos: placePos, block: 'hopper', props: { facing: 'east' } });
  const allowSupport = (_target, support) => support.x === 2 && support.y === 65 && support.z === 0;
  const acceptHit = (cand) =>
    cand.support.x === 2 && cand.support.y === 65 && cand.support.z === 0 &&
    cand.normal.x === -1 && cand.normal.y === 0 && cand.normal.z === 0;
  const hitOpts = { placementSpec: spec, normal: reqNormal, acceptHit, allowReplaceable: true };

  // 1. When east face is reachable airborne, prepareJumpPlacement returns the east-support witness without mutating activeHit
  const activeHit = {
    support: { x: 2, y: 65, z: 0 },
    normal: { x: -1, y: 0, z: 0 },
    point: { x: 2, y: 65.5, z: 0.5 },
    delta: { x: 0, y: 0.5, z: 0.5 },
    jumping: true,
  };
  const snapshotBefore = structuredClone(activeHit);
  const origSetControl = bot.setControlState.bind(bot);
  bot.setControlState = (k, on) => {
    origSetControl(k, on);
    if (k === 'jump' && on) {
      queueMicrotask(() => {
        bot.entity.position = pos(0.5, 65.03, 0.5);
        bot.entity.onGround = false;
        bot.emit('physicsTick');
      });
    }
  };
  const ctx = context();
  const op = { bot, guard: ctx.guard, signal: ctx.signal, wait: (p) => p, epoch: 1 };
  const verified = await d.prepareJumpPlacement(op, activeHit, {
    placePos, targetPos, hitOpts, allowSupport, sneaking: true,
  });
  assert.deepEqual(verified.support, targetPos);
  assert.deepEqual(verified.normal, reqNormal);
  assert.deepEqual(verified.hit.support, targetPos);
  assert.deepEqual(activeHit, snapshotBefore, 'input witness must not be silently mutated');

  // 2. Remove requested support (2,65,0) while keeping floor (1,64,0) solid & reachable -> must throw OUT_OF_REACH, NEVER click floor
  bot.entity.position = pos(0.5, 64, 0.5);
  bot.entity.onGround = true;
  bot.cells.set('2,65,0', 'air');
  bot.setControlState = (k, on) => {
    origSetControl(k, on);
    if (k === 'jump' && on) {
      queueMicrotask(() => {
        bot.entity.position = pos(0.5, 65.03, 0.5);
        bot.entity.onGround = false;
        bot.emit('physicsTick');
        queueMicrotask(() => {
          bot.entity.position = pos(0.5, 64, 0.5);
          bot.entity.onGround = true;
          bot.emit('physicsTick');
        });
      });
    }
  };
  await assert.rejects(
    d.prepareJumpPlacement(op, activeHit, {
      placePos, targetPos, hitOpts, allowSupport, sneaking: true,
    }),
    (err) => err?.code === 'OUT_OF_REACH' && /airborne/i.test(err.message)
  );
  assert.deepEqual(activeHit, snapshotBefore, 'failed airborne recheck must not mutate activeHit to floor');
});

test('R1F-4 P1-8 & P1-9: v5Move propagates r.dispatched across branches and attributes item drop collection truthfully', async (t) => {
  const { bot, d } = await ready(t);
  bot.entity.id = 1;
  bot.registry.supportFeature = () => 8;

  // P1-8: dispatched: true with zero net displacement must report dispatch:'sent' (never notSent / wholeCallNotSent)
  d.runNavigation = async () => ({
    dispatched: true,
    reached: false,
    reason: 'stuck',
    pos: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z },
    edits: { broken: 0, placed: 0 },
  });
  const stuckRes = await d.v5Move({ to: pos(5, 64, 0), route: 'safe' }, context());
  assert.equal(stuckRes.status, 'blocked');
  assert.equal(stuckRes.reached, false);
  assert.equal(stuckRes.dispatch, 'sent');
  assert.equal(stuckRes.wholeCallNotSent, undefined);

  d.runNavigation = async () => ({
    dispatched: true,
    reached: true,
    pos: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z },
    edits: { broken: 0, placed: 0 },
  });
  const reachedRes = await d.v5Move({ to: pos(0.5, 64, 0.5), route: 'safe' }, context());
  assert.equal(reachedRes.status, 'ok');
  assert.equal(reachedRes.dispatch, 'sent');

  // P1-9a: Drop en route vanishes without self collect packet (even if another item collected & inventory gained)
  slot(bot, 36, stack('oak_log', 1));
  bot.entities[811] = {
    id: 811, name: 'item', metadata: { 8: 1 }, position: pos(2.1, 64, 0.5), width: 0.25, height: 0.25,
    getDroppedItem: () => ({ name: 'oak_log', count: 1 }),
  };
  d.runNavigation = async () => {
    // Unrelated entity 899 collected + inventory count rises, while target 811 vanishes with no collect packet
    bot._client.emit('collect', { collectedEntityId: 899, collectorEntityId: 1, pickupItemCount: 1 });
    slot(bot, 36, stack('oak_log', 2));
    delete bot.entities[811];
    return {
      dispatched: true,
      reached: false,
      reason: 'target_gone',
      pos: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z },
      edits: { broken: 0, placed: 0 },
    };
  };
  const vanishedRes = await d.v5Move({ entityId: 811, route: 'safe' }, context());
  assert.equal(vanishedRes.status, 'blocked');
  assert.equal(vanishedRes.reached, false);
  assert.equal(vanishedRes.collected, false);
  assert.equal(vanishedRes.reason, 'drop_vanished');
  assert.equal(vanishedRes.dispatch, 'sent');
  assert.deepEqual(vanishedRes.inventoryDelta, { item: 'oak_log', delta: 1 });

  // P1-9b: Stale pre-start collectedBySelf entry for same entityId must NOT falsely claim collected
  d.session.collectedBySelf.set(812, { collectedEntityId: 812, collectorEntityId: 1, self: true, item: 'oak_log', count: 1, at: Date.now() - 5000 });
  bot.entities[812] = {
    id: 812, name: 'item', metadata: { 8: 1 }, position: pos(2.1, 64, 0.5), width: 0.25, height: 0.25,
    getDroppedItem: () => ({ name: 'oak_log', count: 1 }),
  };
  d.runNavigation = async () => {
    delete bot.entities[812];
    return { dispatched: false, reached: false, reason: 'target_gone', pos: { x: 0.5, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 } };
  };
  const staleRes = await d.v5Move({ entityId: 812, route: 'safe' }, context());
  assert.equal(staleRes.collected, false);
  assert.equal(staleRes.reason, 'drop_vanished');
  assert.equal(staleRes.dispatch, 'notSent');
  assert.equal(staleRes.wholeCallNotSent, true);

  // P1-9c: Post-start self collect packet for exact entityId reports ok / collected: true
  bot.entities[813] = {
    id: 813, name: 'item', metadata: { 8: 1 }, position: pos(1.1, 64, 0.5), width: 0.25, height: 0.25,
    getDroppedItem: () => ({ name: 'oak_log', count: 1 }),
  };
  d.runNavigation = async () => {
    bot._client.emit('collect', { collectedEntityId: 813, collectorEntityId: 1, pickupItemCount: 1 });
    slot(bot,36,stack('oak_log',3));
    delete bot.entities[813];
    return { dispatched: true, reached: false, reason: 'target_gone', pos: { x: 0.5, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 } };
  };
  const collectedRes = await d.v5Move({ entityId: 813, route: 'safe' }, context());
  assert.equal(collectedRes.status, 'ok');
  assert.equal(collectedRes.reached, true);
  assert.equal(collectedRes.collected, true);
  assert.equal(collectedRes.reason, 'collected');
  assert.equal(collectedRes.dispatch, 'sent');

  // P1-9d: Post-start collect by another entity reports collected_by_other
  bot.entities[814] = {
    id: 814, name: 'item', metadata: { 8: 1 }, position: pos(1.1, 64, 0.5), width: 0.25, height: 0.25,
    getDroppedItem: () => ({ name: 'oak_log', count: 1 }),
  };
  d.runNavigation = async () => {
    bot._client.emit('collect', { collectedEntityId: 814, collectorEntityId: 99, pickupItemCount: 1 });
    bot._client.emit('collect', { collectedEntityId: 899, collectorEntityId: 1, pickupItemCount: 1 });
    slot(bot,36,stack('oak_log',4));
    delete bot.entities[814];
    return { dispatched: true, reached: false, reason: 'target_gone', pos: { x: 0.5, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 } };
  };
  const otherRes = await d.v5Move({ entityId: 814, route: 'safe' }, context());
  assert.equal(otherRes.status, 'blocked');
  assert.equal(otherRes.collected, false);
  assert.equal(otherRes.collectedByOther, true);
  assert.equal(otherRes.obtained, undefined);
  assert.equal(otherRes.reason, 'collected_by_other');
  assert.equal(otherRes.dispatch, 'sent');
});

test('Pickup receipts keep foreign and self collection separate in the same sweep', async t=>{
  const {bot,d}=await ready(t);
  bot.entity.id=1;
  bot.registry.supportFeature=()=>8;
  for (const id of [815,816]) bot.entities[id]={
    id,name:'item',metadata:{8:1},position:pos(2.5,64,.5),getDroppedItem:()=>({name:'oak_log',count:1}),
  };
  t.mock.method(d,'runNavigation',async ()=>{
    bot._client.emit('collect',{collectedEntityId:815,collectorEntityId:99,pickupItemCount:1});
    bot._client.emit('collect',{collectedEntityId:816,collectorEntityId:1,pickupItemCount:1});
    slot(bot,36,stack('oak_log',1));
    delete bot.entities[815];
    delete bot.entities[816];
    return {reached:false,reason:'target_gone',effects:'confirmed'};
  });
  const receipt=await d.pickup({items:['oak_log']},context());
  assert.deepEqual([receipt.status,receipt.collected,receipt.collectedByOther,receipt.obtained],['ok',true,true,1]);
  assert.deepEqual(receipt.collectedEntityIds,[816]);
});

test('R1F-4 P1-11 & S3/F1: _planDefense preserves equipped torso elytra/diamond_chestplate, and resampleReflex drops walled-off skeleton without fabricating retreat', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.tick(1000);
  const { bot, d, body } = await readyFull(t, true);
  bot.entity.id = 1;

  // P1-11a: Equipped elytra in torso slot (6) must NOT be replaced by diamond_chestplate in bag
  const elytraId = mcData.itemsByName.elytra.id;
  const diamondChestId = mcData.itemsByName.diamond_chestplate.id;
  const ironChestId = mcData.itemsByName.iron_chestplate.id;
  bot.inventory.slots[6] = { name: 'elytra', count: 1, slot: 6, type: elytraId };
  bot.inventory.slots[10] = { name: 'diamond_chestplate', count: 1, slot: 10, type: diamondChestId };
  slot(bot, 6, { present: true, itemId: elytraId, itemCount: 1 });
  slot(bot, 10, { present: true, itemId: diamondChestId, itemCount: 1 });
  const elytraPlan = d._planDefense(d.session, bot, Date.now(), [], new Set(), null).plan;
  assert.equal(elytraPlan.action, 'none', `elytra should be preserved, got: ${JSON.stringify(elytraPlan)}`);

  // P1-11b: Equipped diamond_chestplate in torso slot (6) must NOT be replaced by iron_chestplate or equal diamond_chestplate
  bot.inventory.slots[6] = { name: 'diamond_chestplate', count: 1, slot: 6, type: diamondChestId };
  bot.inventory.slots[10] = { name: 'iron_chestplate', count: 1, slot: 10, type: ironChestId };
  bot.inventory.slots[11] = { name: 'diamond_chestplate', count: 1, slot: 11, type: diamondChestId };
  slot(bot, 6, { present: true, itemId: diamondChestId, itemCount: 1 });
  slot(bot, 10, { present: true, itemId: ironChestId, itemCount: 1 });
  slot(bot, 11, { present: true, itemId: diamondChestId, itemCount: 1 });
  const chestPlan = d._planDefense(d.session, bot, Date.now(), [], new Set(), null).plan;
  assert.equal(chestPlan.action, 'none', `diamond_chestplate should be preserved, got: ${JSON.stringify(chestPlan)}`);

  // S3/F1: Lethal arrow -> shield response; a solid wall stops the projectile and cancels that response.
  const shieldId = mcData.itemsByName.shield.id;
  bot.inventory.slots[45] = { name: 'shield', count: 1, slot: 45, type: shieldId };
  slot(bot, 45, { present: true, itemId: shieldId, itemCount: 1 });
  bot.health = 2;
  d.session.damageTracker.reset(2, 0);
  bot.entities[65] = { id: 65, name: 'skeleton', type: 'mob', position: pos(8, 64, 0.5), width: 0.6, height: 1.99, isValid: true };
  bot.entities[66] = { id: 66, name: 'arrow', type: 'projectile', position: pos(1.6, 64.9, 0.5), velocity: pos(-1.2, 0, 0), shooterId: 65, isValid: true };
  const reflexes = [];
  d.on('reflex', (r) => reflexes.push(r));
  t.mock.timers.tick(1000);
  bot.emit('physicsTick');
  const shieldThreat = reflexes.find((r) => r.tier === 20 && r.id === 'mc.use' && r.reason === 'projectile');
  assert.ok(shieldThreat, 'expected initial shield_block THREAT_RESPONSE against inbound skeleton arrow');

  bot.entities[66].position=pos(5.5,64.9,.5);
  for (let y = 64; y <= 66; y++) {
    for (let z = -1; z <= 1; z++) {
      bot.cells.set(`4,${y},${z}`, 'stone');
    }
  }
  t.mock.timers.tick(500);
  assert.equal(
    body.resampleReflex(shieldThreat, { epoch: body.epoch, stopGeneration: body.stopGeneration }),
    null,
    'occluded skeleton shield intent must not fall back to a fabricated retreat'
  );
  const priorRetreatIntent = {
    tier: 20, id: 'mc.move', targetId: 65,
    args: { awayFrom: pos(8, 64, 0.5), distance: 14, route: 'safe', timeoutMs: 4000 },
  };
  assert.equal(
    body.resampleReflex(priorRetreatIntent, { epoch: body.epoch, stopGeneration: body.stopGeneration }),
    null,
    'skeleton occluded behind opaque wall must not fabricate a retreat from pinnedTarget'
  );
});

test('R1F-4 S7 & F5: isUltrawarm avoids snapshot(), and _navigationHost.excludedDrops resolves live positions for NavigationMovements avoidDrops penalty', async (t) => {
  const { NavigationMovements, routeSpec } = await import('../../dist/body/navigation/index.js');
  const { bot, d } = await readyFull(t);
  bot.entity.id = 1;

  // S7: isUltrawarm reads s.ultrawarm -> s.dimensionMeta -> bot.game.dimension with ZERO snapshot() calls
  let snapshotCalls = 0;
  const origSnapshot = d.snapshot.bind(d);
  d.snapshot = (...args) => { snapshotCalls++; return origSnapshot(...args); };

  d.session.ultrawarm = true;
  assert.equal(d.isUltrawarm(), true);
  d.session.ultrawarm = false;
  assert.equal(d.isUltrawarm(), false);

  d.session.ultrawarm = null;
  d.session.dimensionMeta = { ultrawarm: true };
  assert.equal(d.isUltrawarm(), true);
  d.session.dimensionMeta = { ultrawarm: false };
  assert.equal(d.isUltrawarm(), false);

  d.session.dimensionMeta = null;
  bot.game.dimension = 'the_nether';
  assert.equal(d.isUltrawarm(), true);
  bot.game.dimension = 'minecraft:the_nether';
  assert.equal(d.isUltrawarm(), true);
  bot.game.dimension = 'overworld';
  assert.equal(d.isUltrawarm(), false);
  bot.game.dimension = 'the_end';
  assert.equal(d.isUltrawarm(), false);
  bot.game.dimension = 'custom_dim';
  assert.equal(d.isUltrawarm(), null);
  assert.equal(snapshotCalls, 0, 'isUltrawarm must never call snapshot()');

  // F5: excludedDrops() resolves excludedDropIds Set into live/tracked position entries for NavigationMovements
  bot.game.dimension = 'overworld';
  bot.entities[91] = { id: 91, name: 'item', type: 'object', position: pos(2.5, 64, 0.5), isValid: true };
  d.session.trackedDrops.set(92, { id: 92, item: 'cobblestone', count: 1, pos: { x: 4.5, y: 64, z: 0.5 } });
  d.session.excludedDropIds.add(91);
  d.session.excludedDropIds.add(92);
  d.session.excludedDropIds.add(93); // missing position -> skipped cleanly
  assert.equal(d.session.excludedDropIds instanceof Set, true);

  const ctx = context();
  const host = d._navigationHost({ bot, guard: ctx.guard, signal: ctx.signal, wait: (p) => p, epoch: 1 });
  const resolved = host.excludedDrops();
  assert.equal(Array.isArray(resolved), true);
  assert.deepEqual(resolved, [
    { id: 91, x: 2.5, y: 64, z: 0.5, pos: { x: 2.5, y: 64, z: 0.5 } },
    { id: 92, x: 4.5, y: 64, z: 0.5, pos: { x: 4.5, y: 64, z: 0.5 } },
  ]);

  // Verify NavigationMovements applies the 6000-cost pickup avoidance penalty using host.excludedDrops()
  const terrain = d.terrain();
  const baseOpts = {
    terrain,
    spec: routeSpec('safe'),
    blockPolicy: d.blockPolicy,
    worldProfile: profile.name,
    dimension: 'overworld',
  };
  const fromNode = { x: 0, y: 64, z: 0, medium: 'ground', remainingBreak: 0, remainingPlace: 0, remainingDoors: 0, remainingBlocks: 0 };
  const toNode = { x: 2, y: 64, z: 0, medium: 'ground' };
  const withoutAvoid = new NavigationMovements({ ...baseOpts, avoidDrops: [] })
    .edge(fromNode, toNode, 'walk', 'walk', 250);
  const withAvoid = new NavigationMovements({ ...baseOpts, avoidDrops: host.excludedDrops() })
    .edge(fromNode, toNode, 'walk', 'walk', 250);
  assert.ok(withoutAvoid && withAvoid);
  assert.equal(withAvoid.cost - withoutAvoid.cost, 6000);
});

test('R2F-2 R2-1: v5Window / mc.window blocks partial split out of craftingResultSlot without sending clicks, while allowing full-stack take', async (t) => {
  const { bot, d, body } = await readyAdapter(t);
  const ingot5 = stack('iron_ingot', 5);
  const furnaceWin = {
    id: 18,
    type: 'minecraft:furnace',
    craftingResultSlot: 2,
    inventoryStart: 3,
    inventoryEnd: 39,
    slots: Array(39).fill(null),
    selectedItem: null,
  };
  furnaceWin.slots[2] = { name: 'iron_ingot', count: 5 };
  bot._client.emit('open_window', { windowId: 18, inventoryType: 13, windowTitle: 'Furnace' });
  bot.currentWindow = furnaceWin;
  bot.emit('windowOpen', furnaceWin);
  inboundList(bot, { 2: ingot5 }, 18, 39);

  const clicks = [];
  const writesBefore = bot.writes.length;
  bot.clickWindow = async (slotIdx, button, mode) => {
    clicks.push({ slotIdx, button, mode });
    if (slotIdx === 2 && button === 0 && mode === 0) {
      furnaceWin.selectedItem = { name: 'iron_ingot', count: 5 };
      furnaceWin.slots[2] = null;
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: ingot5 });
      bot._client.emit('set_slot', { windowId: 18, slot: 2, item: absent });
    } else if (slotIdx === 3 && button === 0 && mode === 0) {
      furnaceWin.selectedItem = null;
      furnaceWin.slots[3] = { name: 'iron_ingot', count: 5 };
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: absent });
      bot._client.emit('set_slot', { windowId: 18, slot: 3, item: ingot5 });
    }
  };

  // Partial move from furnace output slot (craftingResultSlot === 2): blocked pre-send with 0 clicks / 0 packets!
  const partialRes = await body.execute('mc.window', { action: 'move', from: 2, to: 3, count: 2 }, context());
  assert.equal(partialRes.status, 'blocked');
  assert.equal(partialRes.dispatch, 'notSent');
  assert.equal(partialRes.effects, 'confirmed');
  assert.equal(partialRes.reason, 'result_slot_atomic_take_only');
  assert.equal(clicks.length, 0);
  assert.equal(bot.writes.length, writesBefore);

  // Full-stack move from furnace output slot (count === 5): allowed and uses 2 left clicks!
  const fullRes = await body.execute('mc.window', { action: 'move', from: 2, to: 3, count: 5 }, context());
  assert.equal(fullRes.status, 'ok');
  assert.equal(fullRes.effects, 'confirmed');
  assert.equal(fullRes.count, 5);
  assert.deepEqual(clicks, [
    { slotIdx: 2, button: 0, mode: 0 },
    { slotIdx: 3, button: 0, mode: 0 },
  ]);
});

test('R2F-2 R2-6: v5Move drop attribution uses monotonic collectEventSeq with zero backward time slack', async (t) => {
  const { bot, d } = await ready(t);
  bot.entity.id = 1;
  bot.registry.supportFeature = () => 8;

  // 1. Pre-existing collectedBySelf record 20ms before v5Move starts (inside old 50ms slack) must NEVER match as collected: true
  d.session.collectedBySelf.set(820, {
    collectedEntityId: 820,
    collectorEntityId: 1,
    self: true,
    item: 'oak_log',
    count: 1,
    at: Date.now() - 20,
  });
  bot.entities[820] = {
    id: 820, name: 'item', metadata: { 8: 1 }, position: pos(2.1, 64, 0.5), width: 0.25, height: 0.25,
    getDroppedItem: () => ({ name: 'oak_log', count: 1 }),
  };
  d.runNavigation = async () => {
    delete bot.entities[820];
    return { dispatched: false, reached: false, reason: 'target_gone', pos: { x: 0.5, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 } };
  };
  const recentStaleRes = await d.v5Move({ entityId: 820, route: 'safe' }, context());
  assert.equal(recentStaleRes.status, 'blocked');
  assert.equal(recentStaleRes.collected, false);
  assert.equal(recentStaleRes.reason, 'drop_vanished');

  // 2. Real collect packet emitted immediately BEFORE v5Move (even same millisecond!) must NOT falsely claim collected for reused entityId
  bot._client.emit('collect', { collectedEntityId: 821, collectorEntityId: 1, pickupItemCount: 1 });
  const preSeq = d.session.collectEventSeq;
  assert.ok(preSeq >= 1);
  assert.equal(d.session.collectedBySelf.get(821)?.eventSeq, preSeq);
  bot.entities[821] = {
    id: 821, name: 'item', metadata: { 8: 1 }, position: pos(2.1, 64, 0.5), width: 0.25, height: 0.25,
    getDroppedItem: () => ({ name: 'oak_log', count: 1 }),
  };
  d.runNavigation = async () => {
    delete bot.entities[821];
    return { dispatched: true, reached: false, reason: 'target_gone', pos: { x: 0.5, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 } };
  };
  const sameMsStaleRes = await d.v5Move({ entityId: 821, route: 'safe' }, context());
  assert.equal(sameMsStaleRes.status, 'blocked');
  assert.equal(sameMsStaleRes.collected, false);
  assert.equal(sameMsStaleRes.reason, 'drop_vanished');

  // 3. Post-start collect packet with eventSeq > startCollectEventSeq reports ok / collected: true
  bot.entities[822] = {
    id: 822, name: 'item', metadata: { 8: 1 }, position: pos(1.1, 64, 0.5), width: 0.25, height: 0.25,
    getDroppedItem: () => ({ name: 'oak_log', count: 1 }),
  };
  d.runNavigation = async () => {
    bot._client.emit('collect', { collectedEntityId: 822, collectorEntityId: 1, pickupItemCount: 1 });
    slot(bot,36,stack('oak_log',1));
    delete bot.entities[822];
    return { dispatched: true, reached: false, reason: 'target_gone', pos: { x: 0.5, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 } };
  };
  const postSelfRes = await d.v5Move({ entityId: 822, route: 'safe' }, context());
  assert.equal(postSelfRes.status, 'ok');
  assert.equal(postSelfRes.reached, true);
  assert.equal(postSelfRes.collected, true);
  assert.equal(postSelfRes.reason, 'collected');
  assert.ok(d.session.collectedBySelf.get(822)?.eventSeq > preSeq);

  // 4. Reused entityId previously collected by self, now collected by other post-start -> collected_by_other
  bot.entities[822] = {
    id: 822, name: 'item', metadata: { 8: 1 }, position: pos(1.1, 64, 0.5), width: 0.25, height: 0.25,
    getDroppedItem: () => ({ name: 'oak_log', count: 1 }),
  };
  d.runNavigation = async () => {
    bot._client.emit('collect', { collectedEntityId: 822, collectorEntityId: 77, pickupItemCount: 1 });
    delete bot.entities[822];
    return { dispatched: true, reached: false, reason: 'target_gone', pos: { x: 0.5, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 } };
  };
  const postOtherRes = await d.v5Move({ entityId: 822, route: 'safe' }, context());
  assert.equal(postOtherRes.status, 'blocked');
  assert.equal(postOtherRes.collected, false);
  assert.equal(postOtherRes.reason, 'collected_by_other');
  assert.ok(d.session.collectedByOther.get(822)?.eventSeq > preSeq);

  // A new spawn that reuses the current target ID cannot supply its receipt.
  bot.entities[823]={
    id:823,name:'item',uuid:'first',metadata:{8:1},position:pos(2.1,64,.5),
    getDroppedItem:()=>({name:'oak_log',count:1}),
  };
  d.runNavigation=async()=>{
    bot.emit('entityGone',bot.entities[823]);
    const replacement=bot.entities[823]={...bot.entities[823],uuid:'second'};
    bot.emit('entitySpawn',replacement);
    bot._client.emit('collect',{collectedEntityId:823,collectorEntityId:77,pickupItemCount:1});
    delete bot.entities[823];
    return {dispatched:true,reached:false,reason:'target_gone'};
  };
  const replacedRes=await d.v5Move({entityId:823,route:'safe'},context());
  assert.equal(replacedRes.reason,'drop_vanished');
  assert.equal(replacedRes.collectedByOther,undefined);
});

test('W2A-1 repro: runSelectedVitalExit requires isStableWaterExit for drowning, water forbids Tier-60 idle proposals, and s.lastSamples debounces per-tier', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const { bot, d } = await ready(t);
  bot.entity.id = 1;
  bot.registry.supportFeature = () => 8;

  // (a) Mid-pool breathable water surface (feet still in water, onGround: false) must NOT report reached: true
  bot.cells.set('0,63,0', 'water');
  bot.cells.set('0,64,0', 'water');
  bot.entity.position = pos(0.5, 64, 0.5);
  bot.entity.onGround = false;
  bot.entity.isInWater = true;
  bot.oxygenLevel = 4;
  const ctx = context();
  const resMidPool = await d.operation(ctx, async (op) => d.runSelectedVitalExit(
    d._navigationHost(op, { readOnly: false }),
    {
      escape: 'drowning',
      vitalPlan: {
        pos: pos(0.5, 64, 0.5),
        exitKey: '0,64,0',
        regionKey: 'overworld|0,16,0',
        stateSig: 'midpool',
        route: [],
      },
    },
    { mode: 'safe' },
    op,
  ));
  assert.notEqual(resMidPool.reached, true, 'floating mid-pool must not declare stable drowning exit reached');
  assert.equal(resMidPool.reason, 'already_breathable');
  assert.equal(resMidPool.dispatch, 'notSent');

  // An actually submerged eye makes this shore route an escape, not a no-op.
  bot.cells.set('0,65,0','water');
  bot.cells.set('1,63,0', 'water');
  bot.cells.set('1,64,0', 'water');
  bot.cells.set('2,63,0', 'stone');
  const origSetControl = bot.setControlState.bind(bot);
  bot.setControlState = (k, on) => {
    origSetControl(k, on);
    if (bot.entity.position.x >= 2) {
      bot.entity.onGround = true;
      bot.entity.isInWater = false;
    }
  };
  const shoreRes = await d.operation(context(), async (op) => d.runSelectedVitalExit(
    d._navigationHost(op, { readOnly: false }),
    {
      escape: 'drowning',
      vitalPlan: {
        pos: pos(2.5, 64, 0.5),
        exitKey: '2,64,0',
        regionKey: 'overworld|0,16,0',
        stateSig: 'shore',
        route: [{ x: 1.5, y: 64, z: 0.5, motion: 'swim_horz' }, { x: 2.5, y: 64, z: 0.5, motion: 'walk' }],
      },
    },
    { mode: 'safe' },
    op,
  ));
  bot.setControlState = origSetControl;
  assert.equal(shoreRes.reached, true);
  assert.equal(shoreRes.effects, 'confirmed');

  // (b) Shallow standing water must forbid ALL Tier-60 IDLE_AUTONOMY proposals (pickup + gaze/curiosity)
  bot.cells.clear();
  bot.cells.set('0,64,0', 'water');
  bot.entity.position = pos(0.5, 64, 0.5);
  bot.entity.onGround = true;
  bot.entity.isInWater = true;
  bot.oxygenLevel = 20;
  bot.entities[80] = {
    id: 80, name: 'item', metadata: { 8: 1 }, position: pos(2.5, 64, 0.5),
    getDroppedItem: () => ({ name: 'iron_ingot', count: 1 }),
  };
  bot.entities[12] = {
    id: 12, uuid: 'alex', username: 'Alex_2', name: 'player', type: 'player',
    position: pos(5.5, 64, 0.5), eyeHeight: 1.62,
  };
  const seen = [];
  d.on('reflex', (r) => seen.push(r));
  bot.emit('physicsTick');
  t.mock.timers.tick(350);
  bot.emit('physicsTick');
  t.mock.timers.tick(8500);
  bot.emit('physicsTick');
  assert.equal(seen.some((r) => r.tier === 60), false, 'Tier-60 idle proposals must be forbidden in water');

  // (c) Per-tier debounce: alternating Tier-10 <-> Tier-60 must not bypass Tier-60 5000ms debounce
  delete bot.entities[12];
  bot.cells.clear();
  bot.entity.position = pos(0.5, 64, 0.5);
  bot.entity.isInWater = false;
  seen.length = 0;
  t.mock.timers.tick(250);
  bot.emit('physicsTick');
  assert.equal(seen.at(-1)?.tier, 60);
  assert.equal(seen.at(-1)?.id, 'mc.move');
  const firstPickupCount = seen.filter((r) => r.tier === 60).length;

  bot.cells.set('0,64,0', 'lava');
  t.mock.timers.tick(50);
  bot.emit('physicsTick');
  assert.equal(seen.at(-1)?.tier, 10);

  bot.cells.delete('0,64,0');
  t.mock.timers.tick(50);
  bot.emit('physicsTick');
  assert.equal(seen.filter((r) => r.tier === 60).length, firstPickupCount, 'Tier-10 interleave must not clear Tier-60 debounce');
});

test('W2A-2 repro: post_threat_return no longer triggers 3m pull inside leash, localSectionRev ignores distant edits, and block_change/multi_block_change dedup against blockUpdate', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20000 });
  const { bot, d } = await readyFull(t);
  bot.entity.id = 1;
  bot.registry.supportFeature = () => 8;
  d.autonomy.setAnchor('base', { pos: pos(0.5, 64, 0.5), radius: 12, worldProfile: 'local', dimension: 'overworld', source: 'test' });
  bot.emit('physicsTick'); // sync initial epoch/lifecycle before simulating prior threat
  d.autonomy._lastThreatAt = Date.now() - 6000;

  // (a) Inside 12m leash (5m away, outside legacy 3m range) -> returnPending=false, no post_threat_return, idle_pickup allowed
  bot.entity.position = pos(5.5, 64, 0.5);
  bot.entities[900] = {
    id: 900, name: 'item', metadata: { 8: 1 }, position: pos(7.5, 64, 0.5),
    getDroppedItem: () => ({ name: 'iron_ingot', count: 1 }),
  };
  const reflexes = [];
  d.on('reflex', (r) => reflexes.push(r));
  assert.equal(d.returnPending(bot), false);
  t.mock.timers.tick(250);
  bot.emit('physicsTick');
  assert.equal(reflexes.at(-1)?.id, 'mc.move');
  assert.equal(reflexes.at(-1)?.args?.entityId, 900);
  assert.equal(reflexes.some((r) => r.ruleId === 'post_threat_return'), false);

  // Outside 12m leash (14m away) -> returnPending=true & post_threat_return proposes after stableWindowMs
  delete bot.entities[900];
  bot.entity.position = pos(14.5, 64, 0.5);
  assert.equal(d.returnPending(bot), true);
  t.mock.timers.tick(300);
  bot.emit('physicsTick');
  t.mock.timers.tick(1600);
  bot.emit('physicsTick');
  assert.equal(reflexes.at(-1)?.ruleId, 'post_threat_return');

  // (b) Distant block_change must NOT reset a drop refusal.
  bot.entity.position = pos(0.5, 64, 0.5);
  d.autonomy.clearReturnIntent();
  d.autonomy._lastThreatAt = null;
  bot.entities[901] = {
    id: 901, name: 'item', metadata: { 8: 1 }, position: pos(2.5, 64, 0.5),
    getDroppedItem: () => ({ name: 'iron_ingot', count: 1 }),
  };
  const localRevBefore = d.worldQuery.localSectionRev(pos(0.5, 64, 0.5), 1);
  d.autonomy.recordReflexOutcome({
    id: 'mc.move',
    ruleId: 'idle_pickup',
    targetId: 901,
    dropPos: pos(2.5, 64, 0.5),
    emptySlots: 35,
    localSectionRev: localRevBefore,
    sectionRev: d.worldQuery.sectionRev,
    epoch: d.epoch,
    stopGeneration: d.stopGeneration,
    status: 'blocked',
    reason: 'no_path',
    now: Date.now(),
  });
  const oakSid = mcData.blocksByName.oak_planks.defaultState;
  bot._client.emit('block_change', { location: pos(96, 64, 96), type: oakSid });
  reflexes.length = 0;
  t.mock.timers.tick(300);
  bot.emit('physicsTick');
  assert.equal(reflexes.some((r) => r.ruleId === 'idle_pickup'), false, 'distant sectionRev bump must not clear local drop backoff');
  delete bot.entities[901];

  // (c) Real Mineflayer order (blockUpdate -> block_change / multi_block_change) patches worldQuery only ONCE per cell
  let patchPosCalls = 0;
  let patchBatchCalls = 0;
  const origPatchPos = d.worldQuery.patchPos.bind(d.worldQuery);
  d.worldQuery.patchPos = (...args) => { patchPosCalls++; return origPatchPos(...args); };
  const origPatchBatch = d.worldQuery.sectionIndex.patchSectionBatch.bind(d.worldQuery.sectionIndex);
  d.worldQuery.sectionIndex.patchSectionBatch = (...args) => { patchBatchCalls++; return origPatchBatch(...args); };

  const serverBlocks = [];
  d.on('serverBlock', (ev) => serverBlocks.push(ev));
  t.mock.timers.tick(50);
  const stoneSid = mcData.blocksByName.stone.defaultState;
  const cellA = pos(2, 64, 2);
  bot.cells.set(key(cellA), 'oak_planks');
  bot.emit('blockUpdate', { position: cellA, stateId: stoneSid }, { position: cellA, stateId: oakSid });
  bot._client.emit('block_change', { location: cellA, type: oakSid });
  assert.equal(patchPosCalls, 1, 'block_change after blockUpdate must patch worldQuery once');
  assert.equal(serverBlocks.length, 1);

  patchPosCalls = 0;
  patchBatchCalls = 0;
  serverBlocks.length = 0;
  const encodeRec = (lx, ly, lz, sid) => (BigInt(sid) << 12n) | (BigInt(lx) << 8n) | (BigInt(lz) << 4n) | BigInt(ly);
  const c1 = pos(3, 64, 3), c2 = pos(4, 64, 4);
  bot.emit('blockUpdate', { position: c1, stateId: stoneSid }, { position: c1, stateId: oakSid });
  bot.emit('blockUpdate', { position: c2, stateId: stoneSid }, { position: c2, stateId: oakSid });
  bot._client.emit('multi_block_change', {
    chunkCoordinates: { x: 0, y: 4, z: 0 },
    records: [encodeRec(3, 0, 3, oakSid), encodeRec(4, 0, 4, oakSid)],
  });
  assert.equal(patchPosCalls, 2);
  assert.equal(patchBatchCalls, 0, 'multi_block_change must not double-patch cells already handled by blockUpdate');
  assert.equal(serverBlocks.length, 2);
});

test('W2A-3 repro: smooth cosmetic gaze avoids ActionArbiter churn and orphan bot.look, and observeReflex throttles routine ticks with bypasses and caches', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 30000 });
  const { bot, d } = await ready(t);
  bot.entity.id = 1;
  bot.registry.supportFeature = () => 8;
  let arbiterAcquires = 0;
  const fakeArbiter = {
    lease: null,
    pausedLease: null,
    acquire() { arbiterAcquires++; throw new Error('cosmetic gaze must not acquire ActionArbiter'); },
  };
  d.setAutonomyStack(d.autonomy, d.stopLatch, { arbiter: fakeArbiter });

  const smoothLookCalls = [];
  bot.look = (yaw, pitch, force) => {
    smoothLookCalls.push({ yaw, pitch, force });
    bot.entity.yaw = yaw;
    bot.entity.pitch = pitch;
    return Promise.resolve();
  };

  // (a) express() & idle curiosity tick smoothly in physicsTick without bot.look(..., false) or arbiter churn
  const reflexes = [];
  d.on('reflex', (r) => reflexes.push(r));
  assert.equal(d.express('turn', { targetPos: pos(5, 65, 5) }), true);
  assert.equal(smoothLookCalls.some((c) => c.force === false), false, 'must never emit orphan bot.look(..., false)');
  bot.writes.length = 0;
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(50);
    bot.emit('physicsTick');
  }
  assert.ok(bot.writes.some((w) => w.type === 'look'), 'smooth gaze must step look packets during physicsTick');

  // Cancels immediately on stopControls()
  assert.equal(d.express('turn', { targetPos: pos(-8, 64, 5) }), true);
  await d.stopControls();
  bot.writes.length = 0;
  t.mock.timers.tick(50);
  bot.emit('physicsTick');
  assert.equal(bot.writes.some((w) => w.type === 'look'), false, 'stopControls must cancel cosmetic gaze immediately');

  // Idle curiosity with _hostArbiter bound must NOT emit reflex to DaemonCore or acquire ActionArbiter
  t.mock.timers.tick(8500);
  bot.writes.length = 0;
  bot.emit('physicsTick');
  assert.equal(arbiterAcquires, 0);
  assert.equal(reflexes.some((r) => r.id === 'mc.look'), false, 'idle gaze with host arbiter must stay local without reflex/arbiter churn');
  t.mock.timers.tick(50);
  bot.emit('physicsTick');
  assert.ok(bot.writes.some((w) => w.type === 'look'), 'idle curiosity should step locally via smooth gaze controller');

  // (b) 20Hz routine observeReflex throttled to 4-5Hz, caches computeLoadedChunkRadius/armor, and bypasses on close/new hostile
  let planDefenseCalls = 0;
  const origPlanDefense = d._planDefense.bind(d);
  d._planDefense = (...args) => { planDefenseCalls++; return origPlanDefense(...args); };

  let authItemCalls = 0;
  const origAuthItems = d.authoritativeItems.bind(d);
  d.authoritativeItems = (...args) => { authItemCalls++; return origAuthItems(...args); };

  const terrain = d.terrain();
  let rayCalls = 0;
  const origRay = terrain.clearRay.bind(terrain);
  terrain.clearRay = (...args) => { rayCalls++; return origRay(...args); };

  bot.entities[500] = { id: 500, uuid: 'p500', username: 'Alex', name: 'player', type: 'player', position: pos(4.5, 64, 0.5), eyeHeight: 1.62 };
  planDefenseCalls = 0;
  authItemCalls = 0;
  rayCalls = 0;
  for (let i = 0; i < 20; i++) {
    t.mock.timers.tick(50);
    bot.emit('physicsTick');
  }
  assert.ok(planDefenseCalls <= 6, `expected <=6 defense scans in 1s at 4-5Hz, got ${planDefenseCalls}`);
  assert.ok(rayCalls <= 6, `expected <=6 player LOS rays in 1s at 4-5Hz, got ${rayCalls}`);
  assert.ok(authItemCalls <= 1, `expected <=1 authoritativeItems scan when ledger.seq unchanged, got ${authItemCalls}`);

  // Close (<=8m) newly spawned hostile bypasses throttle immediately on next 50ms tick
  armFixture(bot);
  bot.entities[501] = { id: 501, name: 'skeleton', type: 'mob', position: pos(6.5, 64, 0.5), width: 0.6, height: 1.99 };
  t.mock.timers.tick(50);
  bot.emit('physicsTick');
  assert.equal(reflexes.at(-1)?.id, 'mc.attack', 'close new hostile must bypass 20Hz reflex throttle');

  // computeLoadedChunkRadius caches by (chunkX, chunkZ, chunkEventSeq)
  let getColCalls = 0;
  bot.world = {
    getColumn(cx, cz) {
      getColCalls++;
      return Math.abs(cx) <= 1 && Math.abs(cz) <= 1 ? {} : null;
    },
  };
  d.snapshot();
  const afterFirstSnap = getColCalls;
  d.snapshot();
  assert.equal(getColCalls, afterFirstSnap, 'snapshot at same chunk must reuse cached loadedChunkRadius');
  bot.emit('chunkColumnLoad', new Vec3(32, 0, 0));
  d.snapshot();
  assert.ok(getColCalls > afterFirstSnap, 'chunkColumnLoad must invalidate loadedChunkRadius cache');
});

test('W2A-4 repro: selfCollected returns confirmed effects, floating underwater mc.dig blocks pre-send, pickup skips 150ms stall, and container snapshot verifies generation', async (t) => {
  // (a) selfCollected with partial navigation receipt still confirms collection
  {
    const { bot, d } = await ready(t);
    bot.entity.id = 1;
    bot.registry.supportFeature = () => 8;
    bot.entities[830] = {
      id: 830, name: 'item', metadata: { 8: 1 }, position: pos(1.1, 64, 0.5), width: 0.25, height: 0.25,
      getDroppedItem: () => ({ name: 'oak_log', count: 1 }),
    };
    d.runNavigation = async () => {
      bot._client.emit('collect', { collectedEntityId: 830, collectorEntityId: 1, pickupItemCount: 1 });
      slot(bot,36,stack('oak_log',1));
      delete bot.entities[830];
      return { dispatched: true, reached: false, effects: 'partial', reason: 'target_gone', pos: pos(0.5, 64, 0.5), edits: { broken: 0, placed: 0 } };
    };
    const res = await d.v5Move({ entityId: 830, route: 'safe' }, context());
    assert.equal(res.status, 'ok');
    assert.equal(res.collected, true);
    assert.equal(res.effects, 'confirmed');
  }

  // (b) Floating underwater mc.dig proceeds without artificial unstable_dig_stance gate + abort after digSent -> sent + unknown
  {
    const { bot, d } = await ready(t);
    bot.entity.id = 1;
    bot.cells.set('0,64,0', 'water');
    bot.cells.set('0,65,0', 'water');
    bot.cells.set('1,64,0', 'stone');
    bot.entity.position = pos(0.5, 64, 0.5);
    bot.entity.onGround = false;
    let digCalls = 0;
    bot.dig = async () => {
      digCalls++;
      blockPacket(bot, pos(1, 64, 0), 'air');
    };

    const floatRes = await d.digAt({ x: 1, y: 64, z: 0 }, context(), () => {});
    assert.equal(floatRes.status, 'ok');
    assert.equal(floatRes.dug, true);
    assert.equal(digCalls, 1);

    // Grounded underwater dig proceeds; aborting after digSent returns sent + unknown
    bot.cells.set('1,64,0', 'stone');
    bot.entity.onGround = true;
    const digStarted = Promise.withResolvers();
    const digGate = Promise.withResolvers();
    bot.dig = async () => {
      digCalls++;
      digStarted.resolve();
      await digGate.promise;
    };
    const ctx = context();
    const pendingDig = d.digAt({ x: 1, y: 64, z: 0 }, ctx, () => {});
    await digStarted.promise;
    ctx.cancel();
    digGate.resolve();
    const err = await pendingDig.catch((e) => e);
    assert.equal(digCalls, 2);
    assert.equal(err.code, 'INTERRUPTED');
    assert.equal(err.details?.dispatch, 'sent');
    assert.equal(err.details?.effects, 'unknown');
  }

  // (c) pickup() fast path skips 150ms + Goals.within(0.3) stall when drop is in pickup box & collected
  {
    const { bot, d } = await ready(t);
    bot.entity.id = 1;
    bot.registry.supportFeature = () => 8;
    bot.entities[831] = {
      id: 831, name: 'item', metadata: { 8: 1 }, position: pos(0.95, 64, 0.5), width: 0.25, height: 0.25,
      getDroppedItem: () => ({ name: 'oak_log', count: 1 }),
    };
    let navCalls = 0;
    const origNav = d.runNavigation.bind(d);
    d.runNavigation = (...args) => { navCalls++; return origNav(...args); };
    setTimeout(() => {
      bot._client.emit('collect', { collectedEntityId: 831, collectorEntityId: 1, pickupItemCount: 1 });
      delete bot.entities[831];
      localItem(bot, 'oak_log', 1, 36);
      slot(bot, 36, stack('oak_log', 1));
    }, 35);
    const t0 = performance.now();
    const gained = await d.operation(context(), (op) => d.pickup(
      { origin: pos(1.5, 64.5, 0.5), radius: 4.5, items: new Set(['oak_log']), timeoutMs: 3000, waitForSpawnMs: 500 },
      op,
    ));
    const elapsed = performance.now() - t0;
    assert.equal(gained.obtained, 1);
    assert.equal(navCalls, 0, 'in-box drop must not trigger secondary Goals.within(0.3) stall');
    assert.ok(elapsed < 170, `expected shortened pickup quietSince tail <170ms, took ${elapsed.toFixed(1)}ms`);
  }

  // (d) _recordOpenedContainerSnapshot verifies opened.generation === active.generation
  {
    const { bot, d } = await readyFull(t);
    const win = { id: 5, type: 'minecraft:chest', title: 'Chest', inventoryStart: 27, slots: Array(63).fill(null) };
    bot.currentWindow = win;
    bot._client.emit('open_window', { windowId: 5 });
    const genA = d.ledger.windowGeneration;
    d.ledger.current = { id: 5, window: win, generation: genA, containerSlots: Array(27).fill(null), cursor: null, needsContents: false };
    d.session.lastOpenedContainer = {
      epoch: d.epoch,
      dimension: 'overworld',
      pos: pos(1, 64, 0),
      windowId: 5,
      generation: genA,
      block: 'chest',
    };
    // Simulate double-chest window re-open incrementing generation while lastOpenedContainer holds stale genA
    d.ledger.open(5);
    const genB = d.ledger.windowGeneration;
    d.ledger.current = { id: 5, window: win, generation: genB, containerSlots: Array(27).fill(null), cursor: null, needsContents: false };
    assert.notEqual(genA, genB);
    assert.equal(d._recordOpenedContainerSnapshot(d.session), null);
  }
});

test('W2A-5 repro: slimming removes travelTo and lastWorldMutationAt, and attackEntity detects fusing creeper via shared isCreeperFusing', async (t) => {
  const { bot, d } = await ready(t);
  bot.entity.id = 1;
  assert.equal(d.travelTo, undefined);
  assert.equal(Object.hasOwn(d.session, 'lastWorldMutationAt'), false);
  bot.entities[77] = { id: 77, name: 'creeper', type: 'mob', position: pos(2.0, 64, 0.5), metadata: { 16: 1 } };
  bot.attack=()=>assert.fail('must not swing into an active fuse');
  const res = await d.attackEntity({ entityId: 77, radius: 6, maxHits: 1, timeoutMs: 250 }, context());
  assert.equal(res.status, 'blocked');
  assert.equal(res.hits,0);
  assert.equal(res.effects, 'confirmed');
});

test('F2 repro (Task 2): driver infers drowning cause on health/threatSample and does not arm post_threat_return', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20000 });
  const { bot, d } = await readyFull(t);
  bot.entity.id = 1;
  d.autonomy.setAnchor('base', { pos: pos(0.5, 64, 0.5), radius: 10, worldProfile: 'local', dimension: 'overworld', source: 'test' });
  bot.entity.position = pos(20.5, 63, 0.5);
  bot.cells.set('20,63,0', 'water');
  bot.cells.set('20,64,0', 'water');
  bot.entity.isInWater = true;
  bot.oxygenLevel = 0;

  // Drowning health drop with no attacker
  bot.health = 18;
  bot.emit('health');
  const drownSample = d.threatSample();
  assert.equal(drownSample.damageWindow.lastDamageAt, 20000);
  assert.equal(drownSample.damageWindow.lastNonDrowningDamageAt, null);
  assert.equal(drownSample.damageWindow.events.at(-1)?.cause, 'drowning');

  // Surface and evaluate reflexes: drowning damage must NOT arm returnPending / _returnIntent
  bot.cells.delete('20,64,0');
  bot.cells.set('20,64,0', 'air');
  bot.entity.position = pos(20.5, 64, 0.5);
  bot.entity.isInWater = false;
  bot.oxygenLevel = 20;
  t.mock.timers.tick(500);
  bot.emit('physicsTick');
  assert.equal(d.autonomy._returnIntent, null);
  assert.equal(d.returnPending(bot), false);

  // Subsequent combat damage from skeleton (entity 78) MUST set lastNonDrowningDamageAt and arm returnPending
  bot.entities[78] = { id: 78, name: 'skeleton', type: 'mob', position: pos(26.5, 64, 0.5), width: 0.6, height: 1.99 };
  bot._client.emit('damage_event', { entityId: 1, sourceCauseId: 79, sourceDirectId: 79, sourceTypeId: 0 });
  bot.health = 15;
  bot.emit('health');
  const combatSample = d.threatSample();
  assert.equal(combatSample.damageWindow.lastNonDrowningDamageAt, 20500);
  assert.ok(d.autonomy._returnIntent, 'combat damage must arm _returnIntent');
  assert.equal(d.returnPending(bot), true);
});

test('R2F-A repro (Task 3): zombie damage_event older than 1000ms expires so subsequent drowning health tags cause:drowning', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 20000 });
  const { bot, d } = await readyFull(t);
  bot.entity.id = 1;
  bot.entities[50] = { id: 50, name: 'zombie', type: 'mob', position: pos(2, 64, 0.5), width: 0.6, height: 1.95 };

  // Zombie hit at t = 20000 sets lastDamageSourceId = 50 and lastNonDrowningDamageAt = 20000
  bot._client.emit('damage_event', { entityId: 1, sourceCauseId: 51, sourceDirectId: 51, sourceTypeId: 0 });
  bot.health = 17;
  bot.emit('health');
  const combatSample = d.threatSample();
  assert.equal(combatSample.damageWindow.events.at(-1)?.sourceId, 50);
  assert.equal(combatSample.damageWindow.lastNonDrowningDamageAt, 20000);

  // >1000ms later, bot drowns with health event and NO damage_event
  t.mock.timers.tick(1500);
  bot.entity.position = pos(20.5, 63, 0.5);
  bot.cells.set('20,63,0', 'water');
  bot.cells.set('20,64,0', 'water');
  bot.entity.isInWater = true;
  bot.oxygenLevel = 0;
  bot.health = 15;
  bot.emit('health');

  const drownSample = d.threatSample();
  assert.equal(drownSample.damageWindow.events.at(-1)?.cause, 'drowning');
  assert.equal(drownSample.damageWindow.events.at(-1)?.sourceId, undefined);
  assert.equal(drownSample.damageWindow.lastNonDrowningDamageAt, 20000);

  // Healing jump clears lastDamageSourceId/At even within <= 1000ms of an earlier hit
  t.mock.timers.tick(500);
  bot._client.emit('damage_event', { entityId: 1, sourceCauseId: 51, sourceDirectId: 51, sourceTypeId: 0 });
  bot.health = 13;
  bot.emit('health');
  assert.equal(d.threatSample().damageWindow.lastNonDrowningDamageAt, 22000);
  t.mock.timers.tick(200);
  bot.health = 20;
  bot.emit('health');
  t.mock.timers.tick(200);
  bot.health = 18;
  bot.emit('health');
  const postHealDrown = d.threatSample();
  assert.equal(postHealDrown.damageWindow.events.at(-1)?.cause, 'drowning');
  assert.equal(postHealDrown.damageWindow.events.at(-1)?.sourceId, undefined);
  assert.equal(postHealDrown.damageWindow.lastNonDrowningDamageAt, 22000);
});

test('F2 repro (Task 3): shoreless deep-well runSelectedVitalExit treads surface and recovers breath with real physics', async (t) => {
  const req = createRequire(import.meta.url);
  const Block = req('prismarine-block')('1.20.1');
  const { Physics, PlayerState } = req('prismarine-physics');

  let treadCalls = 0;
  const origTread = Locomotion.prototype.treadSurface;
  Locomotion.prototype.treadSurface = function (...args) {
    treadCalls++;
    return origTread.apply(this, args);
  };
  t.after(() => { Locomotion.prototype.treadSurface = origTread; });

  const bot = createMockWellBot();
  function createMockWellBot() {
    const b = new EventEmitter();
    b._client = new EventEmitter();
    const cells = new Map();
    const controls = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false };
    for (let y = 66; y <= 69; y++) cells.set(`0,${y},0`, 'water');
    for (let y = 70; y <= 75; y++) cells.set(`0,${y},0`, 'air');
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (dx === 0 && dz === 0) continue;
        for (let y = 65; y <= 72; y++) cells.set(`${dx},${y},${dz}`, 'stone');
      }
    }
    const rawBlock = (p) => {
      const bp = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
      const k = key(bp);
      const name = cells.has(k) ? cells.get(k) : (bp.y <= 65 ? 'stone' : 'air');
      const def = mcData.blocksByName[name];
      const blk = Block.fromStateId(def.defaultState, 0);
      blk.position = bp;
      return blk;
    };
    Object.assign(b, {
      username: 'GeminiOVO',
      version: '1.20.1',
      players: {},
      entities: {},
      game: { dimension: 'overworld' },
      registry: mcData,
      entity: {
        id: 1,
        position: new Vec3(0.5, 66.2, 0.5),
        velocity: new Vec3(0, 0, 0),
        yaw: 0,
        pitch: 0,
        height: 1.8,
        width: 0.6,
        eyeHeight: 1.62,
        onGround: false,
        isInWater: true,
        isInLava: false,
        effects: {},
      },
      health: 20,
      food: 20,
      oxygenLevel: 4,
      jumpTicks: 0,
      jumpQueued: false,
      inventory: { slots: Array(46).fill(null), emptySlotCount: () => 35 },
      blockAt: rawBlock,
      canSeeBlock: () => true,
      canDigBlock: () => true,
      lookAt: async (pt) => {
        const at = b.entity.position;
        b.entity.yaw = Math.atan2(at.x - pt.x, at.z - pt.z);
      },
      setControlState: (k, v) => { controls[k] = Boolean(v); },
      clearControlStates: () => { for (const k in controls) controls[k] = false; },
      end: () => {},
      _controls: controls,
    });
    b._client.write = () => true;
    b.physics = Physics(mcData, { getBlock: rawBlock });
    return b;
  }

  const d = createMineflayerDriver(profile, { resolveEndpoint: async () => endpoint, createBotImpl: () => bot, loadPathfinder() {} });
  t.after(() => d.disconnect());
  await d.connect(1);
  contents(bot);
  bot.emit('spawn');
  await d.waitForSpawn(1);

  const sampledSurfaceY = [];
  const timer = setInterval(() => {
    bot.physics.simulatePlayer(new PlayerState(bot, bot._controls), { getBlock: bot.blockAt }).apply(bot);
    const eyeBlock = bot.blockAt(bot.entity.position.offset(0, 1.62, 0));
    if (eyeBlock?.name !== 'water') {
      bot.oxygenLevel = Math.min(20, bot.oxygenLevel + 3);
      sampledSurfaceY.push(bot.entity.position.y);
    }
    bot.emit('physicsTick');
  }, 5);
  t.after(() => clearInterval(timer));

  const res = await d.operation({ ...context(), timeoutMs: 3500 }, async (op) => d.runSelectedVitalExit(
    d._navigationHost(op, { readOnly: false }),
    {
      escape: 'drowning',
      vitalPlan: {
        pos: { x: 0, y: 69, z: 0 },
        exitKey: '0,69,0',
        regionKey: 'overworld|0,4,0',
        stateSig: 'deepwell',
        route: [
          { x: 0, y: 67, z: 0, motion: 'swim_up' },
          { x: 0, y: 68, z: 0, motion: 'swim_up' },
          { x: 0, y: 69, z: 0, motion: 'swim_up' },
        ],
      },
    },
    { mode: 'safe' },
    op,
  ));

  assert.equal(treadCalls, 1, 'runSelectedVitalExit must call ex.motion.treadSurface(end)');
  assert.equal(res.ascentProgress, true);
  assert.equal(res.reason, 'ascent_progress');
  assert.ok(bot.oxygenLevel >= 18, `expected breath recovery >=18, got ${bot.oxygenLevel}`);
  assert.ok(sampledSurfaceY.length > 0 && Math.min(...sampledSurfaceY) >= 68.5, 'must tread at surface without sinking back underwater');

  // If treadSurface returns early with ox < 18 well before deadline, finish() must return no_escape (not ascent_progress)
  clearInterval(timer);
  const savedTread = Locomotion.prototype.treadSurface;
  Locomotion.prototype.treadSurface = async () => false;
  t.after(() => { Locomotion.prototype.treadSurface = savedTread; });
  bot.entity.position = new Vec3(0.5, 66.2, 0.5);
  bot.oxygenLevel = 4;
  const earlyFail = await d.operation({ ...context(), timeoutMs: 3500 }, async (op) => {
    const host = d._navigationHost(op, { readOnly: false });
    bot.entity.position = new Vec3(0.5, 69.1, 0.5);
    return d.runSelectedVitalExit(
      host,
      {
        escape: 'drowning',
        vitalPlan: {
          pos: { x: 0, y: 69, z: 0 },
          exitKey: '0,69,0',
          regionKey: 'overworld|0,4,0',
          stateSig: 'earlyfail',
          route: [],
        },
      },
      { mode: 'safe' },
      op,
    );
  });
  assert.equal(earlyFail.reached, false);
  assert.equal(earlyFail.reason, 'no_escape');
});

test('R2F-A repro (Task 2): in-place near-surface drowning recovery within 0.5m of surface returns ascent_progress instead of no_escape', async (t) => {
  const req = createRequire(import.meta.url);
  const Block = req('prismarine-block')('1.20.1');
  const { Physics, PlayerState } = req('prismarine-physics');

  const bot = new EventEmitter();
  bot._client = new EventEmitter();
  const cells = new Map();
  const controls = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false };
  for (let y = 66; y <= 69; y++) cells.set(`0,${y},0`, 'water');
  for (let y = 70; y <= 75; y++) cells.set(`0,${y},0`, 'air');
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      if (dx === 0 && dz === 0) continue;
      for (let y = 65; y <= 72; y++) cells.set(`${dx},${y},${dz}`, 'stone');
    }
  }
  const rawBlock = (p) => {
    const bp = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
    const k = key(bp);
    const name = cells.has(k) ? cells.get(k) : (bp.y <= 65 ? 'stone' : 'air');
    const def = mcData.blocksByName[name];
    const blk = Block.fromStateId(def.defaultState, 0);
    blk.position = bp;
    return blk;
  };
  const startY = 69.0;
  Object.assign(bot, {
    username: 'GeminiOVO',
    version: '1.20.1',
    players: {},
    entities: {},
    game: { dimension: 'overworld' },
    registry: mcData,
    entity: {
      id: 1,
      position: new Vec3(0.5, startY, 0.5),
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      height: 1.8,
      width: 0.6,
      eyeHeight: 1.62,
      onGround: false,
      isInWater: true,
      isInLava: false,
      effects: {},
    },
    health: 20,
    food: 20,
    oxygenLevel: 6,
    jumpTicks: 0,
    jumpQueued: false,
    inventory: { slots: Array(46).fill(null), emptySlotCount: () => 35 },
    blockAt: rawBlock,
    canSeeBlock: () => true,
    canDigBlock: () => true,
    lookAt: async (pt) => {
      const at = bot.entity.position;
      bot.entity.yaw = Math.atan2(at.x - pt.x, at.z - pt.z);
    },
    setControlState: (k, v) => { controls[k] = Boolean(v); },
    clearControlStates: () => { for (const k in controls) controls[k] = false; },
    end: () => {},
  });
  bot._client.write = () => true;
  bot.physics = Physics(mcData, { getBlock: rawBlock });

  const d = createMineflayerDriver(profile, { resolveEndpoint: async () => endpoint, createBotImpl: () => bot, loadPathfinder() {} });
  t.after(() => d.disconnect());
  await d.connect(1);
  contents(bot);
  bot.emit('spawn');
  await d.waitForSpawn(1);

  const timer = setInterval(() => {
    bot.physics.simulatePlayer(new PlayerState(bot, controls), { getBlock: bot.blockAt }).apply(bot);
    const eyeBlock = bot.blockAt(bot.entity.position.offset(0, 1.62, 0));
    if (eyeBlock?.name !== 'water') {
      bot.oxygenLevel = Math.min(20, bot.oxygenLevel + 3);
    }
    bot.emit('physicsTick');
  }, 5);
  t.after(() => clearInterval(timer));

  const res = await d.operation({ ...context(), timeoutMs: 3500 }, async (op) => d.runSelectedVitalExit(
    d._navigationHost(op, { readOnly: false }),
    {
      escape: 'drowning',
      vitalPlan: {
        pos: { x: 0, y: 69, z: 0 },
        exitKey: '0,69,0',
        regionKey: 'overworld|0,4,0',
        stateSig: 'nearsurface',
        route: [],
      },
    },
    { mode: 'safe' },
    op,
  ));

  assert.equal(res.ascentProgress, true);
  assert.equal(res.status, 'progress');
  assert.equal(res.reason, 'ascent_progress');
  assert.equal(res.reached, undefined);
  assert.equal(bot.oxygenLevel, 20);
  assert.ok(res.pos.y < startY + 0.5, `expected in-place recovery < startY+0.5 (${startY + 0.5}), got ${res.pos.y}`);
});

test('F2 repro (Task 4): digAt includes playerPos on ok, blocked, and unconfirmed returns', async (t) => {
  const { bot, d } = await ready(t, { digConfirmTimeoutMs: 15 });
  bot.entity.position = pos(0.5, 64, 0.5);
  const target = { x: 1, y: 64, z: 0 };

  const airBlocked = await d.digAt(target, context(), () => {});
  assert.equal(airBlocked.status, 'blocked');
  assert.deepEqual(airBlocked.playerPos, { x: 0.5, y: 64, z: 0.5 });

  bot.cells.set(key(target), 'stone');
  bot.dig = () => blockPacket(bot, target, 'air');
  const okRes = await d.digAt(target, { ...context(), direct: true }, () => {});
  assert.equal(okRes.status, 'ok');
  assert.deepEqual(okRes.playerPos, { x: 0.5, y: 64, z: 0.5 });

  bot.cells.set(key(target), 'stone');
  bot.dig = () => {};
  const unconfirmedRes = await d.digAt(target, { ...context(), direct: true }, () => {});
  assert.equal(unconfirmedRes.status, 'unconfirmed');
  assert.deepEqual(unconfirmedRes.playerPos, { x: 0.5, y: 64, z: 0.5 });
});

test('F2 repro (Task 5): smooth cosmetic gaze emits single look packet per frame with real Mineflayer physics', async (t) => {
  const bot = createMockWellBotForPhysics();
  function createMockWellBotForPhysics() {
    const b = new EventEmitter();
    b._client = new EventEmitter();
    b._client.state = 'play';
    const writes = [];
    Object.assign(b, {
      username: 'GeminiOVO',
      version: '1.20.1',
      players: {},
      entities: {},
      game: { dimension: 'overworld' },
      registry: mcData,
      entity: {
        id: 1,
        position: new Vec3(0.5, 64, 0.5),
        velocity: new Vec3(0, 0, 0),
        yaw: 0,
        pitch: 0,
        height: 1.8,
        width: 0.6,
        eyeHeight: 1.62,
        onGround: true,
        effects: {},
      },
      health: 20,
      food: 20,
      isAlive: true,
      writes,
      inventory: { slots: Array(46).fill(null), emptySlotCount: () => 35 },
      supportFeature: () => false,
      blockAt: (p) => {
        const bp = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
        const name = bp.y < 64 ? 'stone' : 'air';
        const def = mcData.blocksByName[name];
        return { name, type: def.id, stateId: def.defaultState, position: bp, boundingBox: name === 'stone' ? 'block' : 'empty', shapes: name === 'stone' ? [[0, 0, 0, 1, 1, 1]] : [] };
      },
      canSeeBlock: () => true,
      canDigBlock: () => true,
      lookAt: async () => {},
      setControlState: () => {},
      clearControlStates: () => {},
      end: () => {},
    });
    b._client.write = (type, data) => {
      writes.push({ type, data });
      return true;
    };
    return b;
  }

  createGuardedPhysicsPlugin()(bot, {});
  bot.emit('login');
  t.after(() => bot.emit('end'));

  const d = createMineflayerDriver(profile, { resolveEndpoint: async () => endpoint, createBotImpl: () => bot, loadPathfinder() {} });
  t.after(() => d.disconnect());
  await d.connect(1);
  contents(bot);
  bot.emit('spawn');
  bot._client.emit('position', { x: 0.5, y: 64, z: 0.5, yaw: 0, pitch: 0, flags: 0, teleportId: 1 });
  await d.waitForSpawn(1);

  const lookCountPerTick = [];
  let writesBeforeTick = 0;
  bot.prependListener('physicsTick', () => {
    writesBeforeTick = bot.writes.filter((w) => w.type === 'look' || w.type === 'position_look').length;
  });

  // Trigger smooth gaze inside physicsTick and let Mineflayer's physics interval run 3 frames
  assert.equal(d.express('turn', { targetPos: pos(5, 65, 5) }), true);
  for (let i = 0; i < 3; i++) {
    await once(bot, 'physicsTick');
    await turn();
    const afterFrameWrites = bot.writes.filter((w) => w.type === 'look' || w.type === 'position_look').length;
    lookCountPerTick.push(afterFrameWrites - writesBeforeTick);
  }
  assert.ok(lookCountPerTick.some((c) => c >= 1), 'expected Mineflayer physics to emit look packet during gaze');
  assert.ok(lookCountPerTick.every((c) => c <= 1), `expected at most 1 look packet per frame, got ${JSON.stringify(lookCountPerTick)}`);
});

test('F2 repro (Task 6): observeReflex uses localSectionRev and bypasses throttle + losDue on newly fusing creeper', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 40000 });
  const { bot, d } = await readyFull(t);
  bot.entity.id = 1;
  armFixture(bot);
  bot.registry.supportFeature = () => 8;
  bot.entity.position = pos(0.5, 64, 0.5);

  let planDefenseCalls = 0;
  const origPlanDefense = d._planDefense.bind(d);
  d._planDefense = (...args) => { planDefenseCalls++; return origPlanDefense(...args); };

  // Pre-existing non-fusing creeper at 4m -> seen on initial tick
  const creeper = bot.entities[601] = {
    id: 601, name: 'creeper', type: 'mob', position: pos(4.5, 64, 0.5), width: 0.6, height: 1.7,
    metadata: { 16: -1 },
  };
  const reflexes = [];
  d.on('reflex', (r) => reflexes.push(r));
  bot.emit('physicsTick');
  planDefenseCalls = 0;

  // Distant block_change (sectionRev bumps globally, localSectionRev stays same) within 220ms must NOT bypass throttle
  const oakSid = mcData.blocksByName.oak_planks.defaultState;
  bot._client.emit('block_change', { location: pos(96, 64, 96), type: oakSid });
  t.mock.timers.tick(50);
  bot.emit('physicsTick');
  assert.equal(planDefenseCalls, 0, 'distant global sectionRev bump must not bypass observeReflex 220ms throttle');

  // First swell forces fresh LOS and decision before either routine interval; it is not a late fuse.
  creeper.metadata[16] = 1;
  t.mock.timers.tick(50);
  bot.emit('physicsTick');
  assert.equal(planDefenseCalls, 1, 'newly fusing creeper must bypass 220ms throttle');
  assert.equal(d.session.lastLosScanAt,Date.now());
  assert.equal(reflexes.at(-1)?.targetId,601,'fresh fuse decision stays bound to the observed creeper');
});

test('F2 repro (Task 7): prepended multi_block_change batches section before Mineflayer blockUpdate without double-patching', async (t) => {
  const bot = fixtureBot();
  bot.registry = mcData;
  const encodeRec = (lx, ly, lz, sid) => (BigInt(sid) << 12n) | (BigInt(lx) << 8n) | (BigInt(lz) << 4n) | BigInt(ly);
  const stoneSid = mcData.blocksByName.stone.defaultState;
  const oakSid = mcData.blocksByName.oak_planks.defaultState;

  // Register Mineflayer-like synchronous blockUpdate emission BEFORE driver.connect()
  bot._client.on('multi_block_change', (pkt) => {
    const c = pkt.chunkCoordinates;
    for (const record of pkt.records) {
      const r = BigInt(record);
      const lx = Number((r >> 8n) & 15n), lz = Number((r >> 4n) & 15n), ly = Number(r & 15n);
      const sid = Number(r >> 12n);
      const p = pos(c.x * 16 + lx, c.y * 16 + ly, c.z * 16 + lz);
      bot.emit('blockUpdate', { position: p, stateId: stoneSid }, { position: p, stateId: sid });
    }
  });

  const d = createMineflayerDriver(profile, { resolveEndpoint: async () => endpoint, createBotImpl: () => bot, loadPathfinder() {} });
  t.after(() => d.disconnect());
  await d.connect(1);
  contents(bot);
  bot.emit('spawn');
  await d.waitForSpawn(1);

  let patchPosCalls = 0;
  let patchBatchCalls = 0;
  let containerInvalidateCalls = 0;
  const origPatchPos = d.worldQuery.patchPos.bind(d.worldQuery);
  d.worldQuery.patchPos = (...args) => { patchPosCalls++; return origPatchPos(...args); };
  const origPatchBatch = d.worldQuery.sectionIndex.patchSectionBatch.bind(d.worldQuery.sectionIndex);
  d.worldQuery.sectionIndex.patchSectionBatch = (...args) => { patchBatchCalls++; return origPatchBatch(...args); };
  const origInvalidate = d.containerMemory.invalidatePos.bind(d.containerMemory);
  d.containerMemory.invalidatePos = (...args) => { containerInvalidateCalls++; return origInvalidate(...args); };

  const serverBlocks = [];
  d.on('serverBlock', (ev) => serverBlocks.push(ev));

  bot._client.emit('multi_block_change', {
    chunkCoordinates: { x: 0, y: 4, z: 0 },
    records: [
      encodeRec(1, 0, 1, oakSid),
      encodeRec(2, 0, 2, oakSid),
      encodeRec(3, 0, 3, oakSid),
    ],
  });

  assert.equal(patchBatchCalls, 1, 'prepended multi_block_change must batch-patch section once');
  assert.equal(patchPosCalls, 0, 'Mineflayer synchronous blockUpdate after prepended multi_block_change must skip patchPos');
  assert.equal(containerInvalidateCalls, 3, 'containerMemory.invalidatePos must run once per cell');
  assert.equal(serverBlocks.length, 3);
});

test('R3F-B repro (Task 2): decoded damage_event type prevents drowning mislabel and supports typed drown', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 30000 });
  const { bot, d } = await readyFull(t);
  bot.entity.id = 1;

  // 1. Sourceless 'fall' damage_event (type 8) at ox=0 in water must NOT be mislabeled 'drowning'
  bot.entity.position = pos(0.5, 64, 0.5);
  bot.cells.set('0,64,0', 'water');
  bot.cells.set('0,65,0', 'water');
  bot.entity.isInWater = true;
  bot.oxygenLevel = 0;

  bot._client.emit('damage_event', { entityId: 1, sourceTypeId: 8, sourceCauseId: 0, sourceDirectId: 0 });
  bot.health = 18;
  bot.emit('health');
  const fallSample = d.threatSample();
  assert.equal(fallSample.damageWindow.events.at(-1)?.cause, undefined);
  assert.equal(fallSample.damageWindow.lastNonDrowningDamageAt, 30000);

  // 2. Sourceless 'magic' damage_event (type 24) at ox=0 must NOT be mislabeled 'drowning'
  t.mock.timers.tick(500);
  bot._client.emit('damage_event', { entityId: 1, sourceTypeId: 24, sourceCauseId: 0, sourceDirectId: 0 });
  bot.health = 16;
  bot.emit('health');
  const magicSample = d.threatSample();
  assert.equal(magicSample.damageWindow.events.at(-1)?.cause, undefined);
  assert.equal(magicSample.damageWindow.lastNonDrowningDamageAt, 30500);

  // 3. Sourceless 'drown' damage_event (type 5) MUST label 'drowning' even when oxygen heuristic would not trigger
  t.mock.timers.tick(500);
  bot.entity.isInWater = false;
  bot.oxygenLevel = 5;
  bot._client.emit('damage_event', { entityId: 1, sourceTypeId: 5, sourceCauseId: 0, sourceDirectId: 0 });
  bot.health = 14;
  bot.emit('health');
  const drownSample = d.threatSample();
  assert.equal(drownSample.damageWindow.events.at(-1)?.cause, 'drowning');
  assert.equal(drownSample.damageWindow.lastNonDrowningDamageAt, 30500);

  // 4. Healing clears lastDamageType so subsequent untyped ox=0 damage falls back to oxygen heuristic
  t.mock.timers.tick(200);
  bot._client.emit('damage_event', { entityId: 1, sourceTypeId: 8, sourceCauseId: 0, sourceDirectId: 0 });
  bot.health = 20;
  bot.emit('health');
  t.mock.timers.tick(200);
  bot.entity.isInWater = true;
  bot.oxygenLevel = 0;
  bot.health = 18;
  bot.emit('health');
  const fallbackDrown = d.threatSample();
  assert.equal(fallbackDrown.damageWindow.events.at(-1)?.cause, 'drowning');
});

test('R4F-B repro (Task 2): DamageWindowTracker.recordSample returns netLoss and driver consumes lastDamage* on loss > 0', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 30000 });
  const { bot, d } = await readyFull(t);
  bot.entity.id = 1;

  // 1. DamageWindowTracker.recordSample returns 0 on initial/no-loss samples and positive netLoss on HP/absorption drop
  const tracker = d.session.damageTracker;
  tracker.reset(null, 0);
  assert.equal(tracker.recordSample(20, 4, 30000), 0);
  assert.equal(tracker.recordSample(20, 4, 30050), 0);
  assert.equal(tracker.recordSample(17, 2, 30100, 5), 5);
  assert.equal(tracker.recordSample(19, 2, 30150), 0);
  tracker.reset(20, 0);
  d.session.lastDamageSourceId = null;
  d.session.lastDamageSourceAt = null;
  d.session.lastDamageType = null;
  d.session.lastDamageTypeAt = null;

  // 2. Pre-drop damage_event survives a zero-loss tick (netLoss === 0) until health drops,
  //    then is consumed so a subsequent unattributed drop within 1000ms does NOT inherit 'fall'
  bot.entity.position = pos(0.5, 64, 0.5);
  bot.cells.set('0,64,0', 'water');
  bot.cells.set('0,65,0', 'water');
  bot.entity.isInWater = true;
  bot.oxygenLevel = 0;

  bot._client.emit('damage_event', { entityId: 1, sourceTypeId: 8, sourceCauseId: 0, sourceDirectId: 0 });
  const preDropSample = d.threatSample();
  assert.equal(preDropSample.damageWindow.events.length, 0);

  bot.health = 18;
  bot.emit('health');
  const fallSample = d.threatSample();
  assert.equal(fallSample.damageWindow.events.length, 1);
  assert.equal(fallSample.damageWindow.events[0].cause, undefined);
  assert.equal(fallSample.damageWindow.lastNonDrowningDamageAt, 30000);
  assert.equal(d.session.lastDamageType, null);

  // Subsequent unattributed drop 200ms later (still < 1000ms) must NOT inherit consumed 'fall' type
  t.mock.timers.tick(200);
  bot.health = 16;
  bot.emit('health');
  const drownSample = d.threatSample();
  assert.equal(drownSample.damageWindow.events.length, 2);
  assert.equal(drownSample.damageWindow.events.at(-1)?.cause, 'drowning');
  assert.equal(drownSample.damageWindow.lastNonDrowningDamageAt, 30000);

  // 3. Attributed mob damage_event is consumed on the first loss and does NOT taint a subsequent untyped drop
  t.mock.timers.tick(200);
  bot.entity.isInWater = false;
  bot.oxygenLevel = 20;
  bot._client.emit('damage_event', { entityId: 1, sourceTypeId: 31, sourceCauseId: 6, sourceDirectId: 6 });
  bot.health = 14;
  bot.emit('health');
  const mobHitSample = d.threatSample();
  assert.equal(mobHitSample.damageWindow.events.at(-1)?.sourceId, 5);
  assert.equal(d.session.lastDamageSourceId, null);
  assert.equal(d.session.lastDamageType, null);

  t.mock.timers.tick(200);
  bot.health = 12;
  bot.emit('health');
  const unattributedSample = d.threatSample();
  assert.equal(unattributedSample.damageWindow.events.at(-1)?.sourceId, undefined);
  assert.equal(unattributedSample.damageWindow.events.at(-1)?.cause, undefined);
});

test('Wave 4 golden vertical slice: 1-durability pickaxe breaks water-edge corridor stone, clears geometry fence on block_change, walks through via PickupController, and handles vanished/merged pickup move', async (t) => {
  const { bot, d, body } = await readyFull(t, true);
  bot.registry = Object.assign(Object.create(d.data), {
    supportFeature: (f) => (f === 'metadataIxOfItem' ? 8 : origMcSupportFeature(f)),
  });
  bot.entity.id = 1;
  bot.entity.position = pos(0.5, 64, 0.5);
  bot.entity.onGround = true;
  bot.quickBarSlot = 0;
  bot.health = 20;
  bot.food = 20;
  bot.oxygenLevel = 20;
  bot.canDigBlock = () => true;

  // Water-edge corridor: (1,64,0) iron_ore (drops raw_iron) is the sole walkable corridor block to (2.5, 64, 0.5).
  bot.cells.set('1,63,1', 'water');
  bot.cells.set('2,63,1', 'water');
  bot.cells.set('1,64,0', 'iron_ore');
  bot.cells.set('1,65,0', 'air');
  bot.cells.set('2,64,0', 'air');
  bot.cells.set('2,65,0', 'air');
  for (const [wx, wy, wz] of [
    [0, 64, 1], [0, 65, 1], [0, 64, -1], [0, 65, -1],
    [1, 64, -1], [1, 65, -1], [2, 64, -1], [2, 65, -1],
  ]) {
    bot.cells.set(`${wx},${wy},${wz}`, 'stone');
  }

  const pickDef = mcData.itemsByName.iron_pickaxe;
  const pickNbt = { type: 'compound', value: { Damage: { type: 'int', value: (pickDef.maxDurability ?? 250) - 1 } } };
  contents(bot, {
    36: { present: true, itemId: pickDef.id, itemCount: 1, nbtData: pickNbt },
  });
  bot.inventory.slots[36] = {
    name: 'iron_pickaxe',
    type: pickDef.id,
    slot: 36,
    count: 1,
    nbt: pickNbt,
  };
  bot.heldItem = bot.inventory.slots[36];

  assert.ok(bot.dig763, 'dig-763 controller must be installed on bot');
  assert.ok(d.pickupController, 'PickupController must be wired onto driver');

  const rawIronDef = mcData.itemsByName.raw_iron;
  const origWrite = bot._client.write.bind(bot._client);
  let sawStopSeq = null;
  bot._client.write = (name, data) => {
    origWrite(name, data);
    if (name === 'block_dig' && data?.status === 2) {
      sawStopSeq = data.sequence;
      queueMicrotask(() => {
        bot._client.emit('acknowledge_player_digging', { sequenceId: data.sequence });
        bot.cells.set('1,64,0', 'air');
        bot._client.emit('block_change', { location: { x: 1, y: 64, z: 0 }, type: mcData.blocksByName.air.defaultState });
        slot(bot, 36, absent);
        bot.inventory.slots[36] = null;
        bot.heldItem = null;
        const drop = {
          id: 901,
          name: 'item',
          type: 'object',
          metadata: { 8: 1 },
          position: pos(2.5, 64, 0.5),
          width: 0.25,
          height: 0.25,
          getDroppedItem: () => ({ name: 'raw_iron', count: 1 }),
        };
        bot.entities[901] = drop;
        bot.emit('entitySpawn', drop);
      });
    }
  };

  let geoUncertainDuringPickup = null;
  let writeLockedDuringPickup = null;
  let observedDuringPickup = null;
  let navBlockedDuringPickup = null;
  const origRunNav = d.runNavigation.bind(d);
  d.runNavigation = async (goal, navOpts, op) => {
    geoUncertainDuringPickup = d.verifier.isGeometryUncertain('1,64,0');
    writeLockedDuringPickup = d.verifier.isWriteLocked('1,64,0');
    observedDuringPickup = d.observedBlock(pos(1, 64, 0));
    navBlockedDuringPickup = d._navigationTerrain().isNavBlocked({ x: 1, y: 64, z: 0 });
    // Walk through the newly opened corridor cell (1,64,0) -> (2.5, 64, 0.5)
    bot.entity.position = pos(2.5, 64, 0.5);
    delete bot.entities[901];
    slot(bot, 37, { present: true, itemId: rawIronDef.id, itemCount: 1 });
    return { reached: true, reason: 'reached', status: 'ok', steps: 2 };
  };

  const ctx = { ...context(1), deadline: Date.now() + 5000 };
  const digRes = await body.execute('mc.dig', { pos: { x: 1, y: 64, z: 0 }, collect: true }, ctx);
  assert.equal(digRes.dug, true);
  assert.equal(digRes.broken, true);
  assert.equal(digRes.obtained, 1);
  assert.ok(Number.isInteger(sawStopSeq) && sawStopSeq >= 1);
  assert.equal(geoUncertainDuringPickup, false, 'inbound block_change must clear geometry fence immediately');
  assert.equal(writeLockedDuringPickup, true, 'write lock remains held through post-break pickup sweep');
  assert.equal(observedDuringPickup?.state, 'air');
  assert.equal(navBlockedDuringPickup, false);
  assert.equal(d.verifier.isWriteLocked('1,64,0'), false);
  assert.equal(d.authoritativeCount('raw_iron'), 1);
  assert.equal(d.authoritativeCount('iron_pickaxe'), 0);

  // Merge/vanish during mc.move({ entityId }) with slot gain -> status: 'ok', obtained > 0
  const drop2 = {
    id: 902,
    name: 'item',
    type: 'object',
    metadata: { 8: 1 },
    position: pos(5.5, 64, 0.5),
    width: 0.25,
    height: 0.25,
    getDroppedItem: () => ({ name: 'raw_iron', count: 1 }),
  };
  bot.entities[902] = drop2;
  d.runNavigation = async () => {
    delete bot.entities[902];
    slot(bot, 37, { present: true, itemId: rawIronDef.id, itemCount: 2 });
    bot.entity.position = pos(5.5, 64, 0.5);
    return { reached: true, reason: 'reached', status: 'ok', steps: 1 };
  };
  const pickupMoveRes = await body.execute('mc.move', { entityId: 902, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 2500 }, ctx);
  assert.equal(pickupMoveRes.status, 'ok');
  assert.ok((pickupMoveRes.obtained ?? 0) >= 1);
  assert.equal(d.authoritativeCount('raw_iron'), 2);
  void origRunNav;
});

test('Wave 4 breath & vital escape wiring: tracks raw air_supply ticks, proposes planBreathEscape 2-stage ceiling breach, and executes open-water breath escape', async (t) => {
  const { bot, d } = await readyFull(t);
  bot.entity.id = 1;
  bot.entity.position = pos(0.5, 64, 0.5);
  bot.entity.onGround = true;
  bot.health = 20;

  const mKeys = mcData.entitiesByName?.player?.metadataKeys;
  const airKey = Array.isArray(mKeys) && mKeys.indexOf('air_supply') >= 0 ? mKeys.indexOf('air_supply') : 1;
  bot._client.emit('entity_metadata', {
    entityId: 1,
    metadata: [{ key: airKey, value: 130 }],
  });
  assert.equal(d.ownAirSupply(bot), 130);
  assert.equal(d.threatSample().airSupply, 130);

  // Enclosed submerged cave with air pocket above stone ceiling at (0,66,0) and iron_pickaxe in hand
  for (let x = -1; x <= 1; x++) {
    for (let z = -1; z <= 1; z++) {
      bot.cells.set(`${x},64,${z}`, x === 0 && z === 0 ? 'water' : 'stone');
      bot.cells.set(`${x},65,${z}`, x === 0 && z === 0 ? 'water' : 'stone');
      bot.cells.set(`${x},66,${z}`, 'stone');
      bot.cells.set(`${x},67,${z}`, x === 0 && z === 0 ? 'air' : 'stone');
    }
  }
  bot.entity.isInWater = true;
  bot.oxygenLevel = 9;
  const pickDef = mcData.itemsByName.iron_pickaxe;
  contents(bot, { 36: { present: true, itemId: pickDef.id, itemCount: 1 } });
  bot.inventory.slots[36] = { name: 'iron_pickaxe', type: pickDef.id, slot: 36, count: 1 };
  bot.heldItem = bot.inventory.slots[36];

  const caveCandidates = new Map();
  const caveMotion = new Locomotion({ t: d.terrain(), bot, source: d });
  d.proposeVital(caveCandidates, caveMotion, 'drowning');
  const vitalProp = caveCandidates.get(10);
  assert.ok(vitalProp, 'enclosed underwater cave must yield a vital breach exit');
  assert.equal(vitalProp.id, 'mc.dig');
  assert.equal(vitalProp.category, 'breach_ceiling');
  assert.deepEqual(vitalProp.postBreakVerification?.stages, ['block_change_confirmed', 'eye_breathable_or_oxygen_rising']);

  // Open-water surface recovery via planBreathEscape + runSelectedVitalExit
  const origOpenWaterBlockAt = bot.blockAt;
  bot.blockAt = (p) => {
    const name = p.y <= 60 ? 'stone' : (p.y <= 65 ? 'water' : 'air');
    const def = mcData.blocksByName[name];
    return {
      name,
      type: def.id,
      stateId: def.defaultState ?? def.id,
      position: p,
      boundingBox: def.boundingBox ?? (name === 'stone' ? 'block' : 'empty'),
    };
  };
  bot.entity.position = pos(0.5, 63.2, 0.5);
  bot.entity.onGround = false;
  bot.entity.isInWater = true;
  bot.oxygenLevel = 6;
  bot._client.emit('entity_metadata', { entityId: 1, metadata: [{ key: airKey, value: 90 }] });
  const openMotion = new Locomotion({ t: d.terrain(), bot, source: d });
  const plans = d.vitalExits(openMotion, 'drowning');
  assert.ok(plans.length > 0);
  assert.equal(plans[0].category, 'open_water_surface');

  const origTravel = Locomotion.prototype.travel;
  const origTread = Locomotion.prototype.treadSurface;
  let trodSurface = false;
  t.after(() => {
    Locomotion.prototype.travel = origTravel;
    Locomotion.prototype.treadSurface = origTread;
  });
  Locomotion.prototype.travel = async function (edge) {
    this.bot.entity.position = pos(edge.x + 0.5, edge.y + 0.2, edge.z + 0.5);
    return true;
  };
  Locomotion.prototype.treadSurface = async function () {
    trodSurface = true;
    this.bot.oxygenLevel = 20;
    bot._client.emit('entity_metadata', { entityId: 1, metadata: [{ key: airKey, value: 300 }] });
    return { recovered: true };
  };
  const res = await d.operation(context(1), (op) => d.runSelectedVitalExit(
    d._navigationHost(op, { readOnly: false }),
    { escape: 'drowning', vitalPlan: plans[0] },
    { mode: 'safe' },
    op,
  ));
  assert.equal(trodSurface, true);
  assert.equal(res.reached, true);
  bot.blockAt = origOpenWaterBlockAt;
});

test('Wave 4 combat & respawn readiness: trident drowned + inbound projectile shield without deadlock + ranged bow encounter + recovering guardrails', async (t) => {
  const { bot, d, body } = await readyFull(t, true);
  bot.registry = Object.assign(Object.create(d.data), {
    supportFeature: (f) => (f === 'metadataIxOfItem' ? 8 : origMcSupportFeature(f)),
  });
  bot.entity.id = 1;
  bot.entity.position = pos(0.5, 64, 0.5);
  bot.entity.onGround = true;
  bot.health = 20;
  bot.food = 20;

  const shieldDef = mcData.itemsByName.shield;
  const bowDef = mcData.itemsByName.bow;
  const arrowDef = mcData.itemsByName.arrow;
  const swordDef = mcData.itemsByName.stone_sword;
  contents(bot, {
    36: { present: true, itemId: bowDef.id, itemCount: 1 },
    37: { present: true, itemId: arrowDef.id, itemCount: 8 },
    38: { present: true, itemId: swordDef.id, itemCount: 1 },
    45: { present: true, itemId: shieldDef.id, itemCount: 1 },
  });
  bot.inventory.slots[36] = { name: 'bow', type: bowDef.id, slot: 36, count: 1 };
  bot.inventory.slots[37] = { name: 'arrow', type: arrowDef.id, slot: 37, count: 8 };
  bot.inventory.slots[38] = { name: 'stone_sword', type: swordDef.id, slot: 38, count: 1 };
  bot.inventory.slots[45] = { name: 'shield', type: shieldDef.id, slot: 45, count: 1 };
  bot.heldItem = bot.inventory.slots[36];
  bot.quickBarSlot = 0;

  // Spawn trident-wielding drowned + inbound arrow
  bot.entities[51] = {
    id: 51,
    name: 'drowned',
    type: 'mob',
    position: pos(8.5, 64, 0.5),
    equipment: [{ name: 'trident' }],
    heldItem: { name: 'trident' },
  };
  bot.entities[52] = {
    id: 52,
    name: 'arrow',
    type: 'projectile',
    position: pos(5.5, 65.5, 0.5),
    velocity: pos(-0.85, 0, 0),
    isValid: true,
  };

  const sample = d.threatSample();
  assert.ok(sample.rangedCount >= 1, 'drowned holding trident must count as a ranged threat');
  assert.ok((sample.projectiles?.length ?? 0) >= 1, 'inbound hostile projectile must be sampled');

  // Shield raised exposes live state via BodyPort.threatSample and stays up during v5Move inside shielded s.combat
  d.session.shieldRaised = true;
  assert.equal(body.threatSample().shield.raised, true);

  let deactivatedDuringMove = false;
  bot.deactivateItem = () => { deactivatedDuringMove = true; d.session.shieldRaised = false; };
  d.session.combat = { targetId: 51, tracker: { markSwung() {}, onDamageEvent() {}, onEntityStatus() {}, onEntityRemoved() {} } };
  const origNavMove = d.runNavigation;
  d.runNavigation = async () => ({ reached: true, pos: pos(1.5, 64, 0.5), edits: { broken: 0, placed: 0 } });
  await d.v5Move({ to: { x: 1.5, y: 64, z: 0.5 }, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 2000 }, { ...context(1), deadline: Date.now() + 2000 });
  d.runNavigation = origNavMove;
  assert.equal(deactivatedDuringMove, false, 'strafe move inside shielded encounter must not drop offhand shield');
  d.session.combat = null;
  d.session.shieldRaised = false;
  d.session.lastShieldBlockEndAt = null;

  // A lethal incoming trident can still take the emergency slot while combat owns movement.
  d.session.combat = { targetId: 51 };
  bot.health=4;
  Object.assign(bot.entities[52],{name:'trident',position:pos(1.6,64.9,.5),velocity:pos(-1.2,0,0)});
  const emergencies=[];
  d.on('reflex',intent=>emergencies.push(intent));
  bot.emit('physicsTick');
  const shieldProp=emergencies.find(intent=>intent.tier===20);
  assert.equal(shieldProp?.id,'mc.use');
  assert.equal(shieldProp?.args.hand,'off');
  assert.equal(shieldProp?.reason,'projectile');
  d.session.combat = null;
  bot.health=20;

  // Ranged bow encounter via CombatEncounter
  delete bot.entities[51];
  delete bot.entities[52];
  bot.entities[77] = {
    id: 77,
    name: 'zombie',
    type: 'mob',
    position: pos(14.5, 64, 0.5),
    health: 20,
    width: 0.6,
    height: 1.95,
    isValid: true,
  };
  let shotCount = 0;
  let drawStarted = false;
  const arrowDmgTypeId = [...d.session.damageKinds.entries()].find(([, n]) => n === 'arrow')?.[0] ?? 30;
  const resolveRangedShot = () => {
    if (!drawStarted) return;
    drawStarted = false;
    shotCount++;
    const proj = { id: 910, name: 'arrow', type: 'projectile', position: pos(1.2, 65.4, 0.5), isValid: true };
    bot.entities[910] = proj;
    bot.emit('entitySpawn', proj);
    bot._client.emit('damage_event', {
      entityId: 77,
      sourceTypeId: arrowDmgTypeId,
      sourceCauseId: 2,
      sourceDirectId: 911,
    });
    delete bot.entities[77];
    bot._client.emit('entity_destroy', { entityIds: [77] });
  };
  bot.activateItem = () => { drawStarted = true; };
  bot.deactivateItem = () => { resolveRangedShot(); };
  const origWriteCombat = bot._client.write.bind(bot._client);
  bot._client.write = (name, data) => {
    origWriteCombat(name, data);
    if (name === 'use_item') drawStarted = true;
    if (name === 'block_dig' && data?.status === 5) resolveRangedShot();
  };
  const attackRes = await body.execute('mc.attack', { entityId: 77, mode: 'ranged', radius: 24, maxHits: 1 }, { ...context(1), deadline: Date.now() + 5000 });
  assert.equal(attackRes.modeUsed, 'ranged');
  assert.ok((attackRes.shotsFired ?? shotCount) >= 1);

  // Respawn readiness with 4 pillagers: StopLatch preserved, readiness ready/recovering, no ranged_rush chase-out
  const readinessEvents = [];
  const reflexEvents = [];
  body.on('readiness', (ev) => readinessEvents.push(ev));
  body.on('reflex', (ev) => reflexEvents.push(ev));
  assert.equal(d.stopLatch.halted, false);
  bot.emit('death');
  bot.entity.position = pos(20.5, 64, 20.5);
  contents(bot, {});
  bot.inventory.slots = Array(46).fill(null);
  bot.heldItem = null;
  for (let i = 0; i < 4; i++) {
    bot.entities[200 + i] = {
      id: 200 + i,
      name: 'pillager',
      type: 'mob',
      position: pos(32.5 + i, 64, 20.5),
      equipment: [{ name: 'crossbow' }],
    };
  }
  bot.emit('respawn');
  bot.emit('spawn');
  await body.waitForSpawn(d.epoch);

  assert.equal(d.stopLatch.halted, false, 'death/respawn must not mutate owner StopLatch');
  assert.equal(d.readinessState(), 'ready/recovering');
  assert.equal(body.readinessState(), 'ready/recovering');
  assert.ok(readinessEvents.some((e) => e.state === 'ready/recovering'));

  bot.emit('physicsTick');
  assert.equal(reflexEvents.some((e) => e.reason === 'ranged_rush'), false, 'recovering readiness must not emit ranged_rush chase-out');

  // Verify recovering suppresses ranged_rush via AutonomyStack and clears back to ready/available once safe/geared
  for (let i = 0; i < 4; i++) delete bot.entities[200 + i];
  const chestDef = mcData.itemsByName.iron_chestplate;
  contents(bot, { 6: { present: true, itemId: chestDef.id, itemCount: 1 }, 36: { present: true, itemId: swordDef.id, itemCount: 1 } });
  bot.inventory.slots[6] = { name: 'iron_chestplate', type: chestDef.id, slot: 6, count: 1 };
  bot.inventory.slots[36] = { name: 'stone_sword', type: swordDef.id, slot: 36, count: 1 };
  bot.heldItem = bot.inventory.slots[36];
  d.session.lastReflexEvalAt = null;
  bot.emit('physicsTick');
  assert.equal(d.readinessState(), 'ready/available');
  assert.equal(body.readinessState(), 'ready/available');
  assert.ok(readinessEvents.some((e) => e.state === 'ready/available'));
});


test('V5.3 dig at (136.5,93,20.5) reuses only live faces and explains pre-send refusals',async t=>{
  const {bot,d,body}=await readyAdapter(t);
  const targets=[93,92,91].map(y=>({x:137,y,z:20}));
  const [top,middle,bottom]=targets;
  bot.entity.position=pos(136.5,93,20.5);
  bot.entity.onGround=true;
  bot.cells.set('136,92,20','stone');
  for (const p of targets) bot.cells.set(key(p),'stone');
  let sent=0;
  bot.dig=b=>{
    sent++;bot.cells.set(key(b.position),'air');blockPacket(bot,b.position,'air');
  };
  const dig=(p,extra={})=>body.execute('mc.dig',{pos:p,expectedBlock:'stone',autoApproach:false,...extra},context());
  const covered=await dig(middle);
  assert.equal(covered.reason,'occluded');
  assert.deepEqual(covered.occluderPos,top);
  assert.deepEqual(covered.blockerPos,top);
  bot.cells.set(key(top),'iron_ore');
  assert.equal((await dig(top)).reason,'target_changed');
  assert.equal((await dig(top,{expectedBlock:'iron_ore',requireDrops:true})).reason,'needs_tool');
  bot.cells.set(key(top),'stone');
  d.verifier.uncertainCells.add(key(top));
  const fenced=await dig(top);
  assert.deepEqual([fenced.reason,fenced.blockerPos,fenced.dispatch],['write_fence',top,'notSent']);
  d.verifier.uncertainCells.delete(key(top));
  bot.cells.set('142,93,20','stone');
  const far={x:142,y:93,z:20};
  assert.equal((await dig(far)).reason,'out_of_reach');
  const nav=t.mock.method(d,'runNavigation',async()=>({reached:false,diagnosis:{blocker:middle}}));
  const noStance=await dig(far,{autoApproach:true});
  nav.mock.restore();
  assert.deepEqual([noStance.reason,noStance.blockerPos],['no_approach_stance',middle]);
  assert.equal(sent,0);

  const geometry=t.mock.method(WorldGeometry.prototype,'hit');
  for (const target of targets) {
    const result=await dig(target);
    assert.equal(result.broken,true,JSON.stringify(result));
    assert.equal(result.effects,'confirmed');
  }
  assert.equal(sent,3);
  const hits=geometry.mock.calls.filter(c=>c.arguments[0]==='dig');
  assert.deepEqual(hits.map(c=>[key(c.arguments[2]),Boolean(c.arguments[3]?.witness)]),
    targets.flatMap(target=>[[key(target),false],[key(target),true]]),
    'one live witness per target, rechecked without choosing a new face at dispatch');

  bot.cells.set(key(bottom),'stone');
  t.mock.method(bot,'lookAt',()=>{
    for (const cover of [top,middle]) {
      bot.cells.set(key(cover),'stone');
      blockPacket(bot,cover,'stone');
    }
  });
  const changedRay=await dig(bottom);
  assert.equal(changedRay.reason,'occluded');
  assert.ok(changedRay.occluderPos);
  assert.equal(sent,3,'a section change after the aim invalidated the packet witness');
});

test('A direct dig within face reach sends at the near corner and reports a missing receipt as unknown',async t=>{
  const {bot,body}=await readyAdapter(t,{digConfirmTimeoutMs:15});
  const target={x:93,y:64,z:16};
  bot.entity.position=pos(89.2,64,13.4064);
  bot.cells.set(key(target),'grass');
  const dig=()=>body.execute('mc.dig',{pos:target,expectedBlock:'grass',autoApproach:false,timeoutMs:1000},context());
  const send=t.mock.method(bot,'dig',block=>{
    bot.cells.set(key(block.position),'air'); // Optimistic cache only; the server never confirms.
  });
  assert.equal((await dig()).reason,'out_of_reach');
  assert.equal(send.mock.callCount(),0);
  bot.entity.position=pos(89.4064,64,13.4064);
  const result=await dig();
  assert.equal(send.mock.callCount(),1);
  assert.equal(result.broken,false);
  assert.equal(result.effects,'unknown');
});

test('An exposed reflex retreat beyond its minimum range still moves away without edits',async t=>{
  const {bot,d}=await ready(t);
  bot.entity.onGround=true;
  const awayFrom={x:12,y:64,z:.5};
  const result=await d.v5Move({awayFrom,distance:8,route:'safe',maxBreak:0,maxPlace:0,timeoutMs:3000},{
    ...context(),isReflex:true,rangedOrigins:[awayFrom],bypassWorkLeash:true,
  });
  assert.equal(result.reached,true,JSON.stringify(result));
  assert.ok(result.pos.x<=-.5,JSON.stringify(result));
  assert.deepEqual(result.edits,{broken:0,placed:0,opened:0});
});

test('V5.3 dry pause preserves observed move evidence; a pending nested write stays unknown',async t=>{
  const {bot,d}=await ready(t);
  let r, action, record;
  t.mock.method(d,'runNavigation',async(_goal,_spec,op)=>{
    assert.equal(op.mutationRecord,record);
    if (action) action.cancel();
    return r;
  });
  const at={x:1.5,y:64,z:.5}, edits={broken:0,placed:0,opened:0};
  r={reached:false,reason:'interrupted',pos:at,edits,dispatched:true,effects:'confirmed',
    timing:{searchMs:2,execMs:25,totalMs:27,firstInputMs:2}};
  record=createMutationRecord();
  const dry=await d.v5Move({to:at},{...context(),mutationRecord:record});
  assert.deepEqual([dry.effects,dry.pos,dry.edits,dry.timing],['confirmed',at,edits,r.timing]);
  assert.deepEqual(record.summary().observedPose,at);

  action=context();record=createMutationRecord();
  await assert.rejects(d.v5Move({to:at},{...action,mutationRecord:record}),err=>
    err.code==='INTERRUPTED' && err.details.effects==='confirmed' && key(err.details.pos)===key(at));

  action=context();record=createMutationRecord();
  const mutation=record.beginMutation({kind:'block',cellKey:key(at)});
  await assert.rejects(d.v5Move({to:at},{...action,mutationRecord:record}),err=>
    err.code==='INTERRUPTED' && err.details.effects==='unknown' && err.details.dispatch==='sent');
  action=null;
  record.confirmMutation(mutation);
  r={...r,pendingWrite:{action:'dig',pos:at},effects:'unknown'};
  assert.equal((await d.v5Move({to:at},{...context(),mutationRecord:record})).effects,'unknown');
  assert.equal(bot.writes.length,0,'mock navigation did not bypass the real packet gate');
});

test('V5.3 death hints use the observed pre-death pose and upgrade from the 763 respawn packet',async t=>{
  const {bot,d}=await ready(t);
  d.profile={...d.profile,home:{x:3,y:64,z:-2,dimension:'overworld'}};
  const seen=[];
  d.on('lifecycle',e=>seen.push(e));
  const before={x:-6.5,y:64,z:10.5}, packetPos={x:-7,y:63,z:10};
  bot.entity.position=pos(before.x,before.y,before.z);
  bot.emit('death');
  const death=seen.at(-1);
  assert.deepEqual([death.type,death.deathPos,death.deathDimension],['death',before,'overworld']);
  assert.ok(Number.isFinite(death.deathAt));
  assert.deepEqual(d.snapshot().lastDeathHint,{
    pos:before,dimension:'overworld',at:death.deathAt,source:'observed_pose',hintOnly:true,
  });
  bot._client.emit('respawn',{worldName:'minecraft:overworld',dimension:'minecraft:overworld',
    death:{dimensionName:'minecraft:the_nether',location:packetPos}});
  bot.entity.position=pos(.5,64,.5);
  bot.emit('respawn');
  contents(bot);bot.emit('spawn');bot.emit('physicsTick');
  const {lastDeathHint,homeHint}=d.snapshot();
  assert.deepEqual(lastDeathHint,{pos:packetPos,dimension:'the_nether',at:death.deathAt,source:'respawn_packet',hintOnly:true});
  assert.deepEqual(seen.find(e=>e.type==='respawn')?.lastDeathHint,lastDeathHint);
  assert.deepEqual(homeHint,{pos:{x:3,y:64,z:-2},dimension:'overworld',source:'profile',hintOnly:true});
  assert.deepEqual(d.tacticalFrame()?.lastDeathHint,lastDeathHint);
  assert.deepEqual(d.tacticalFrame()?.homeHint,homeHint);
});

test('V5.3 combat kit sees a stored weapon and only explicit fight can propose attack',async t=>{
  const {bot,d}=await ready(t);
  bot.entities[72]={id:72,name:'zombie',type:'mob',position:pos(2.5,64,.5),width:.6,height:1.95};
  const choose=()=>{
    const s=d.session, now=Date.now(), entities=d.combatEntities(24,bot,true);
    const threatSample=d.computeThreatSample(s,bot,now,{threatsOverride:entities});
    const recent=new Set(), {plan,kit}=d._planDefense(s,bot,now,entities,recent,threatSample);
    const inputs=[];
    d._applyDefensePlan((...proposal)=>inputs.push(proposal),s,bot,plan,{entities,recent,threatSample,kit});
    return {plan,kit,inputs};
  };
  const bare=choose();
  assert.equal(bare.kit.hasWeapon,false);
  assert.ok(['break_contact','take_cover'].includes(bare.plan.disposition));
  assert.equal(bare.inputs.find(p=>p[1]==='mc.move')?.[2].maxPlace,0);
  assert.equal(bare.inputs.some(p=>p[1]==='mc.attack'),false);
  const store=d.session._combatEpisodeStore;
  armFixture(bot,12);
  const withdrawing=choose();
  assert.equal(withdrawing.kit.hasWeapon,true,'an authoritative weapon need not be in the hand');
  assert.equal(withdrawing.inputs.some(p=>p[1]==='mc.attack'),withdrawing.plan.disposition==='fight');
  // Compare a fresh equipped encounter separately from the active withdrawal.
  store.reset(Date.now());
  const armed=choose();
  assert.equal(armed.kit.hasWeapon,true);
  assert.equal(armed.plan.disposition,'fight');
  assert.equal(armed.inputs.find(p=>p[1]==='mc.attack')?.[2].entityId,72);
  assert.equal(d.session._combatEpisodeStore,store);
  d.profile={...d.profile,defensiveEditAllowance:2};
  const cover=[], origin={x:2.5,y:64,z:.5};
  d._applyDefensePlan((...proposal)=>cover.push(proposal),d.session,bot,{
    disposition:'take_cover',action:'engage',awayFrom:origin,defensiveEditAllowed:true,rangedOrigins:[origin],
    targetId:72,reason:'crossfire_or_swarm',
  },{});
  assert.deepEqual(cover,[[20,'mc.move',{awayFrom:origin,distance:8,route:'wilderness',maxPlace:2,timeoutMs:6000},
    {urgent:true,bypassWorkLeash:true,rangedOrigins:[origin],preferCover:true,reason:'crossfire_or_swarm',targetId:72}]]);
  bot.emit('death');
  assert.equal(d.session._combatEpisodeStore,null);
});

test('Worker B: scan, approach two occluded ore faces, then only dig the expected live block', async t=>{
  const {bot,d,body}=await readyAdapter(t), ctx=context(), a=pos(2,64,0), b=pos(2,64,1);
  for (let z=0;z<=1;z++) for (let y=64;y<=65;y++) bot.cells.set(key(pos(1,y,z)),'stone');
  bot.cells.set(key(a),'coal_ore'); bot.cells.set(key(b),'coal_ore');
  const found=await body.execute('mc.find',{kind:'blocks',name:'coal_ore',radius:6},ctx);
  assert.equal(found.length,2);
  assert.equal(d.workHit('dig',a,bot),null);
  const move={work:{op:'dig',targets:found.map(o=>o.pos)},route:'safe',maxBreak:0,maxPlace:0};
  assert.throws(()=>validateCapabilityArgs('mc.move',{...move,to:a}),{code:'BAD_ARGUMENT'});
  // In-flight auto-approach can finish after the target's receipt changes.
  let approached=0;
  const nav=t.mock.method(d,'runNavigation',async()=>{
    const next=['air','iron_ore',null][approached++];
    bot.cells.set(key(a),next);
    return {reached:true};
  });
  try {
    for(const reason of ['air','target_changed','unloaded']){
      bot.cells.set(key(a),'coal_ore');
      const r=await body.execute('mc.dig',{pos:a,expectedBlock:'coal_ore'},ctx);
      assert.deepEqual([r.dispatch,r.reason,r.obtained],['notSent',reason,0]);
    }
    assert.equal(approached,3);
  } finally {nav.mock.restore();}
  bot.cells.set(key(a),'coal_ore');
  const approach=await body.execute('mc.move',move,ctx);
  assert.equal(approach.reached,true,JSON.stringify(approach));
  assert.ok([key(a),key(b)].includes(approach.selected.id));
  assert.deepEqual([...approach.coveredIds].sort(),[key(a),key(b)]);
  let digs=0;
  bot.dig=(block,_aim,face)=>{
    digs++;
    assert.equal(key(block.position),key(a));
    assert.deepEqual(face, new Vec3(...Object.values(d.workHit('dig',a,bot).normal)));
    bot.cells.set(key(a),'air');
    blockPacket(bot,a,'air');
  };
  // Report each intervening state without writing it. Air and missing chunk aren't replacements.
  for (const [block,reason] of [['air','air'],['iron_ore','target_changed'],[null,'unloaded']]){
    bot.cells.set(key(a),block);
    const r=await body.execute('mc.dig',{pos:a,expectedBlock:'coal_ore',autoApproach:false},ctx);
    assert.deepEqual([r.status,r.dispatch,r.reason,r.obtained],['blocked','notSent',reason,0]);
  }
  assert.equal(digs,0);
  bot.cells.set(key(a),'coal_ore');
  const look=bot.lookAt;
  bot.lookAt=()=>{ bot.cells.set(key(a),'iron_ore'); };
  const swapped=await body.execute('mc.dig',{pos:a,expectedBlock:'coal_ore',autoApproach:false},ctx);
  assert.deepEqual([swapped.dispatch,swapped.reason,digs],['notSent','target_changed',0]);
  bot.lookAt=look;
  bot.cells.set(key(a),'coal_ore');
  const done=await body.execute('mc.dig',{pos:a,expectedBlock:'minecraft:coal_ore',autoApproach:false},ctx);
  assert.equal(done.broken,true,JSON.stringify(done));
  assert.equal(done.obtained,0);
  assert.equal(digs,1);

  // A generic placement stance still has to honor the caller's explicit chest face.
  bot.cells.set(key(a),'chest');
  const place=pos(2,64,-1), normal={x:0,y:0,z:-1};
  const stance=await body.execute('mc.move',{...move,work:{op:'place',targets:[place]}},ctx);
  assert.deepEqual(stance.coveredIds,[key(place)]);
  bot.heldItem=localItem(bot,'oak_planks',2);slot(bot,36,stack('oak_planks',2));
  const placedState=d.data.blocksByName.oak_planks.defaultState;
  bot.registry.blocksByStateId[placedState]=d.data.blocksByStateId[placedState];
  const send=bot._client.write;
  const placed=[];
  bot._client.write=(type,packet)=>{
    send(type,packet);
    if(type!=='block_place') return;
    placed.push(packet);
    bot._client.emit('block_change',{location:place,type:placedState});
    slot(bot,36,stack('oak_planks',1));
  };
  const used=await body.execute('mc.use',{via:'block',held:'oak_planks',aim:{pos:a,normal},
    want:{block:'oak_planks'},autoApproach:false},ctx);
  assert.equal(used.confirmed,true,JSON.stringify(used));
  assert.equal(placed.length,1);
  assert.equal(key(placed[0].location),key(a));
  assert.equal(placed[0].direction,2); // north face; not the floor beneath the destination
});

test('Worker B: stale zero own air on a dry cave floor neither labels damage nor blocks mining',async t=>{
  const {bot,d}=await ready(t), target=pos(1,64,0), ctx=context();
  bot.entity.id=1;
  bot._client.emit('entity_metadata',{entityId:1,metadata:[{key:1,value:0}]});
  bot.cells.set(key(target),'stone');
  bot.health=18; bot.emit('health');
  assert.notEqual(d.threatSample().damageWindow.events.at(-1)?.cause,'drowning');
  assert.equal(d.hasActiveHazard('drowning'),false);
  const quote=d._quoteDigTarget(bot,target,ctx);
  assert.equal(quote.ok,true);
  assert.equal(quote.airMarginMs,Infinity);
  bot.dig=()=>{ bot.cells.set(key(target),'air'); blockPacket(bot,target,'air'); };
  assert.equal((await d.digAt(target,ctx,()=>{})).broken,true);
  bot.entity.position=pos(.5,63,.5);
  bot.cells.set('0,63,0','water'); bot.cells.set('0,64,0','water');
  assert.equal(d.hasActiveHazard('drowning'),true);
});

test('Worker B: idle leaves nearby junk alone, but admits fitting valuable loot',async t=>{
  const {bot,d}=await ready(t), proposals=[];
  bot.registry.supportFeature=()=>8;
  d.on('reflex',p=>proposals.push(p));
  const loot=(id,item,x)=>bot.entities[id]={id,name:'item',metadata:{8:1},position:pos(x,64,.5),getDroppedItem:()=>({name:item,count:1})};
  loot(701,'rotten_flesh',2.5);
  d.observeReflex(d.session,bot,10000,(kind,p)=>d.emit(kind,p),{forceEval:true});
  assert.equal(proposals.some(p=>p.ruleId==='idle_pickup'),false);
  loot(702,'iron_ingot',4.5);
  d.observeReflex(d.session,bot,10600,(kind,p)=>d.emit(kind,p),{forceEval:true});
  assert.deepEqual(proposals.filter(p=>p.ruleId==='idle_pickup').map(p=>p.targetId),[702]);
});

test('Worker B: TacticalFrame coalesces, carries coverage, and refreshes only local evidence',async t=>{
  t.mock.timers.enable({apis:['Date'],now:20000});
  const {bot,body,d}=await readyAdapter(t);
  const sample=ms=>{t.mock.timers.tick(ms);bot.emit('physicsTick');return body.tacticalFrame();};
  d.snapshot=()=>assert.fail('tactical context must not take a full snapshot');
  assert.deepEqual(sample(0).coverage,{loadedChunks:4,complete:true});
  const first=body.tacticalFrame();
  assert.equal(sample(100).rev,first.rev);
  assert.ok(sample(120).rev>first.rev);
  slot(bot,36,stack('iron_pickaxe',1));
  const withTool=body.tacticalFrame();
  assert.equal(withTool.tools.bestPickaxe,'iron_pickaxe');
  assert.equal(withTool.tools.bestTier,3);
  assert.equal(withTool.capacity.emptySlots,35);
  const ore=pos(2,64,0);
  bot.cells.set(key(ore),'coal_ore');blockPacket(bot,ore,'coal_ore');
  assert.ok(body.tacticalFrame().targets.some(m=>m.block==='coal_ore' && m.state==='visible'));

  const matches=[{block:'coal_ore',pos:ore}];
  Object.defineProperty(matches,'coverage',{value:{sectionsLoaded:1,sectionsUnloaded:1,uncertainSkipped:0}});
  t.mock.method(d.worldQuery,'findBlocksSync',()=>matches);
  d.findBlocks({name:'coal_ore'});
  assert.equal(JSON.parse(JSON.stringify(body.tacticalFrame())).coverage.complete,false);

  bot.cells.set(key(ore),'air');blockPacket(bot,ore,'air');
  const dig=await body.execute('mc.dig',{pos:ore,expectedBlock:'coal_ore'},context());
  assert.equal(dig.dispatch,'notSent');
  const changed=body.tacticalFrame();
  assert.equal(changed.targets.some(m=>key(m.pos)===key(ore)),false);
  assert.equal(changed.friction.at(-1).reason,'air');
  assert.ok(changed.targets.length<=8 && changed.friction.length<=6);
  const threat=bot.entities[17]={id:17,uuid:'new-spawn',name:'zombie',type:'mob',position:pos(9,64,.5)};
  bot.emit('entitySpawn',threat);
  assert.equal(body.tacticalFrame(),null);
  assert.equal(sample(1).threats.nearestName,'zombie');
  assert.equal(bot.writes.filter(w=>w.type==='chat').length,0);
  body.setEpoch(2);
  assert.equal(body.tacticalFrame(),null);
  const fake=new FakeBodyAdapter();
  fake.connect('local',1);fake.setBlock({x:1,y:64,z:0},'diamond_ore');
  fake.snapshot=()=>assert.fail('fake tactical frame must use local data');
  assert.equal(fake.tacticalFrame().targets[0].block,'diamond_ore');
  fake.worldDimension='the_nether';
  assert.equal(fake.tacticalFrame().dimension,'the_nether');
  fake.disconnect();
  assert.equal(fake.tacticalFrame(),null);
});

test('live TacticalFrame reports a fusing creeper only inside the clear 12m eye ray', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 30_000 });
  const { bot, body } = await readyAdapter(t);
  const lines = [];
  const chat = new OwnerChatController({ getBody: () => ({ chat: text => lines.push(text) }), getState: () => 'ready' });
  const sample = () => { t.mock.timers.tick(220); bot.emit('physicsTick'); return body.tacticalFrame(); };
  const spawn = (id, x, fusing) => {
    const entity = bot.entities[id] = { id, uuid: `creeper-${id}`, type: 'mob', name: 'creeper',
      position: pos(x, 64, .5), height: 1.7, metadata: { 16: fusing ? 1 : -1 } };
    bot.emit('entitySpawn', entity);
  };
  const wall = pos(4, 65, 0);
  bot.cells.set(key(wall), 'stone');
  blockPacket(bot, wall, 'stone');
  spawn(73, 8.5, true);
  spawn(74, -12.5, true);
  spawn(75, 2.5, false);
  const hidden = sample();
  assert.equal(hidden.threats.count, 3);
  assert.equal(hidden.threats.visibleFusingCreeper, null);
  chat.handleTacticalTransition(null, hidden);
  await turn();
  assert.deepEqual(lines, []);

  bot.cells.set(key(wall), 'air');
  blockPacket(bot, wall, 'air');
  const visible = sample();
  const fuse = visible.threats.visibleFusingCreeper;
  assert.ok(fuse?.spawnKey);
  assert.deepEqual(fuse, { id: 73, uuid: 'creeper-73', spawnKey: fuse.spawnKey,
    pos: { x: 8.5, y: 64, z: .5 }, dist: 8, fusing: true, state: 'visible' });
  chat.handleTacticalTransition(hidden, visible);
  chat.handleTacticalTransition(visible, sample());
  await turn();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /苦力怕/);
});

test('Worker B: table-window batches accept output only after the pinned result click',async t=>{
  for (const mode of ['confirmed','early_output','stale_close','dirty_cursor']) {
    const {bot,d}=await ready(t), tablePos=pos(1,64,0);
    bot.cells.set(key(tablePos),'crafting_table');
    contents(bot,{9:stack('iron_ingot',6)});
    bot.recipesFor=()=>[{requiresTable:true,result:{count:1},delta:[
      {id:id('iron_ingot'),count:-3},{id:id('iron_pickaxe'),count:1},
    ]}];
    let calls=0, syncs=0, playerRows;
    const dirty=mode==='dirty_cursor';
    t.mock.method(d,'inventoryWaitMs',(_op,max)=>max>=700?max:0);
    bot._syncWindow=async win=>{
      assert.equal(win,bot.inventory);
      syncs++;
      if (mode!=='stale_close' || calls===1) contents(bot,playerRows,0,46,dirty && calls===2?stack('iron_ingot',1):absent);
    };
    bot.craft=async(_recipe,n)=>{
      assert.equal(n,1);
      const j=++calls, windowId=10+j;
      const win={id:windowId,type:'minecraft:crafting',inventoryStart:10,inventoryEnd:46,
        slots:Array(46).fill(null),selectedItem:null};
      bot._client.emit('open_window',{windowId});
      bot.currentWindow=win;
      bot.emit('windowOpen',win);
      const rows={10:j===1?stack('iron_ingot',3):absent};
      for(let i=0;i<j-1;i++) rows[37+i]=stack('iron_pickaxe',1);
      if(mode==='early_output') rows[37]=stack('iron_pickaxe',1);
      contents(bot,rows,windowId,46);
      bot._client.write('window_click',{windowId,slot:0,mouseButton:0,mode:0});
      if(mode!=='early_output') rows[36+j]=stack('iron_pickaxe',1);
      contents(bot,rows,windowId,46); // fresh storage, empty grid and cursor
      playerRows=Object.fromEntries(Object.entries(rows).map(([slot,item])=>[Number(slot)-1,item]));
      bot._client.write('close_window',{windowId});
      bot.currentWindow=null;
      bot.emit('windowClose',win);
    };
    const out=d.craft({item:'iron_pickaxe',count:2,useTable:true},context());
    if (mode==='confirmed') assert.deepEqual(await out,{item:'iron_pickaxe',requested:2,crafted:2,partial:false,effects:'confirmed'});
    else await assert.rejects(out,{code:'UNCONFIRMED_EFFECT',details:{effects:'unknown',dispatch:'sent',item:'iron_pickaxe'}});
    assert.equal(calls,mode==='early_output'?1:2);
    assert.equal(syncs,calls);
  }
});

test('a sent craft never reports notSent if a later click is blocked by a different window',async t=>{
  for (const useTable of [false,true]) {
    const {bot,d}=await ready(t), at=pos(1,64,0);
    bot.cells.set(key(at),'crafting_table');
    contents(bot,{9:stack('oak_log',2)});
    bot.recipesFor=()=>[{result:{count:4},delta:[{id:id('oak_log'),count:-1},{id:id('oak_planks'),count:4}]}];
    const open=(windowId,type,inventoryStart)=>{
      const win={id:windowId,type,inventoryStart,inventoryEnd:inventoryStart+36,slots:Array(inventoryStart+36).fill(null)};
      bot._client.emit('open_window',{windowId});
      bot.currentWindow=win;
      bot.emit('windowOpen',win);
      return win;
    };
    bot.craft=async()=>{
      if (useTable) open(6,'minecraft:crafting',10);
      const windowId=bot.currentWindow?.id??0;
      assert.notEqual(bot._client.write('window_click',{windowId,slot:1,mode:0}),false);
      if (useTable) {
        const win=bot.currentWindow;
        bot.currentWindow=null;
        bot.emit('windowClose',win);
      } else open(7,'minecraft:generic_9x3',27);
      assert.equal(bot._client.write('window_click',{windowId,slot:0,mode:0}),false);
      if (useTable) throw new Error('window lost while crafting');
    };
    // Recipe-qualified callers must retain the same sent marker as ordinary craft calls.
    const ctx={...context(),recipe:{cost:{oak_log:1},yield:4}};
    await assert.rejects(d.craft({item:'oak_planks',count:useTable?2:1,useTable},ctx),{
      code:'UNCONFIRMED_EFFECT',details:{effects:'unknown',dispatch:'sent',item:'oak_planks'},
    });
    assert.equal(bot.writes.filter(w=>w.type==='window_click').length,1);
  }
});

test('craft reuses a matched open table for later batches without an aim or activation',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {bot,d}=await readyFull(t), at=pos(1,64,0), windowId=7;
  createRequire(import.meta.url)('mineflayer/lib/plugins/craft')(bot);
  const log=bot.registry.itemsByName.oak_log.id, planks=bot.registry.itemsByName.oak_planks.id;
  const wire=(itemId,itemCount)=>({present:true,itemId,itemCount});
  bot.cells.set(key(at),'crafting_table');
  const win={id:windowId,type:'minecraft:crafting',inventoryStart:10,inventoryEnd:46,slots:Array(46).fill(null),selectedItem:null,
    findInventoryItem:()=>({slot:10}),updateSlot(slot,item){this.slots[slot]=item;}};
  bot._client.emit('open_window',{windowId});
  bot.currentWindow=win;
  bot.emit('windowOpen',win);
  d.session.lastOpenedContainer={block:'crafting_table',pos:at,windowId,generation:d.ledger.windowGeneration,
    epoch:d.epoch,dimension:bot.game.dimension};
  contents(bot,{10:wire(log,2)},windowId);
  bot.recipesFor=()=>[{requiresTable:true,result:{id:planks,count:4},inShape:[[{id:log,count:-1}]],
    delta:[{id:log,count:-1},{id:planks,count:4}]}];
  t.mock.method(d,'workHit',()=>assert.fail('reopening an already matched table'));
  const activate=bot.activateBlock=()=>assert.fail('unexpected activation packet');
  const listeners=bot.listenerCount('windowOpen');
  let batches=0, syncs=0;
  bot.clickWindow=(slot,mouseButton,mode)=>{
    assert.equal(bot.activateBlock,activate,'startup shim must already be removed before clicks');
    assert.notEqual(bot._client.write('window_click',{windowId,slot,mouseButton,mode}),false);
    if (slot===10) win.selectedItem={type:log};
    if (slot===0) batches++;
  };
  bot.putSelectedItemRange=async()=>{win.selectedItem=null;};
  bot.putAway=slot=>bot.clickWindow(slot,0,0);
  bot.closeWindow=active=>assert.equal(active,win); // retain the table for the next batch in this fixture
  t.mock.method(d,'inventoryWaitMs',(_op,max)=>max>=700?max:0);
  bot._syncWindow=async active=>{
    assert.equal(active,win);
    if (++syncs%2===0) contents(bot,{10:batches===1?wire(log,1):absent,37:wire(planks,4*batches)},windowId);
  };
  const res=await d.craft({item:'oak_planks',count:2,useTable:true},context());
  assert.deepEqual(res,{item:'oak_planks',requested:2,crafted:8,partial:false,effects:'confirmed'});
  assert.equal(syncs,4); // Mineflayer's pre-close sync and our receipt resync, once each per batch
  assert.equal(bot.listenerCount('windowOpen'),listeners);
  assert.equal(d.ledger.windowGeneration,d.session.lastOpenedContainer.generation);
  assert.ok(bot.writes.every(w=>w.type==='window_click'));
  assert.deepEqual(bot.writes.map(w=>w.data.slot),[10,1,0,10,1,0]);
});

test('crafting result click confirms a cleared or identical refilled output only with the matching cursor gain',async t=>{
  for (const [isTable,afterSlot,cursorCount,predictedOnly,confirmed] of [
    [true,4,4,false,true],[false,4,4,false,true],[false,0,4,false,true],
    [true,4,3,false,false],[true,2,4,false,false],[false,4,4,true,false],
  ]) {
    const {bot,d}=await ready(t);
    const win=isTable?{id:8,type:'minecraft:crafting',inventoryStart:10,inventoryEnd:46,slots:Array(46).fill(null)}:bot.inventory;
    if (isTable) {
      bot._client.emit('open_window',{windowId:win.id});
      bot.currentWindow=win;
      bot.emit('windowOpen',win);
    }
    const windowId=isTable?win.id:0, name='oak_planks';
    win.slots[0]={name,count:4};
    contents(bot,{0:stack(name,4)},windowId);
    t.mock.method(d,'inventoryWaitMs',()=>0);
    bot.clickWindow=()=>{
      bot._client.write('window_click',{windowId,slot:0,mode:0});
      win.slots[0]=afterSlot?{name,count:afterSlot}:null;
      win.selectedItem={name,count:cursorCount};
      contents(bot,{0:afterSlot?stack(name,afterSlot):absent},windowId,46,predictedOnly?absent:stack(name,cursorCount));
    };
    const res=await d.v5Window({action:'click',slot:0},context());
    if (confirmed) {
      assert.equal(res.status,'ok');
      assert.equal(res.effects,'confirmed');
      assert.equal(res.cursor.count,4);
      if (afterSlot===4) assert.deepEqual(res.changedSlots,[]);
    } else {
      assert.deepEqual(res,{status:'unconfirmed',effects:'unknown',reason:'cursor_unknown',cursorUnknown:true,dispatch:'sent'});
    }
  }
});

test('a rejected click wait without a blocked pin reports unknown after the actual packet',async t=>{
  const {bot,d}=await ready(t);
  localItem(bot,'coal',4,9);
  contents(bot,{9:stack('coal',4)});
  bot.clickWindow=async()=>{
    bot._client.write('window_click',{windowId:0,slot:9,mode:0});
    assert.equal(d.session.activeWindowClick.sent,true);
    assert.equal(d.session.activeWindowClick.blocked,false);
    throw new Error('click wait expired');
  };
  assert.deepEqual(await d.v5Window({action:'click',slot:9},context()),{
    status:'unconfirmed',effects:'unknown',reason:'cursor_unknown',cursorUnknown:true,dispatch:'sent',
  });
  assert.equal(bot.writes.filter(w=>w.type==='window_click').length,1);
});

test('unknown air does not imply drowning and fresh typed damage clears as soon as the eyes surface',async t=>{
  const {bot,d}=await ready(t), s=d.session;
  assert.equal(d.ownAirSupply(),null);
  assert.equal(d._inferDamageCause(s,bot,10000),null);
  bot.cells.set('0,64,0','water');
  bot.cells.set('0,65,0','water');
  assert.equal(d._inferDamageCause(s,bot,10000),null,'submerged without air data is not proof of drowning');
  for (const type of ['drown','drowning']) {
    s.lastDamageType=type;s.lastDamageTypeAt=10000;
    bot.entity.position=pos(.5,64,.5);
    assert.equal(d._inferDamageCause(s,bot,10001),'drowning');
    bot.entity.position=pos(.5,65,.5);
    assert.equal(d._inferDamageCause(s,bot,10002),null);
  }
});

test('idle loot selection checks each candidate once and falls through when the closer drop is backed off',async t=>{
  const {bot,d}=await ready(t), proposals=[];
  bot.registry.supportFeature=()=>8;
  const addLoot=(id,x)=>bot.entities[id]={id,name:'item',metadata:{8:1},position:pos(x,64,.5),
    getDroppedItem:()=>({name:'iron_ingot',count:1})};
  const nearer=addLoot(701,2.5);
  addLoot(702,4.5);
  d.autonomy.recordReflexOutcome({id:'mc.move',ruleId:'idle_pickup',targetId:701,dropPos:nearer.position,
    now:10000,result:{status:'blocked',collected:false}});
  const checked=t.mock.method(d.autonomy,'isDropBackedOff');
  d.observeReflex(d.session,bot,10100,(_kind,proposal)=>proposals.push(proposal),{forceEval:true});
  assert.deepEqual(proposals.filter(p=>p.ruleId==='idle_pickup').map(p=>p.targetId),[702]);
  assert.deepEqual(checked.mock.calls.map(c=>c.arguments[0].dropId),[701,702]);
});
