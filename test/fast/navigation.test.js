import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';
import pathfinder from 'mineflayer-pathfinder';
import { PlacementVerifier } from '../../dist/body/placement-verifier.js';
import { BlockWritePolicy } from '../../dist/policy/block-write-policy.js';
import { chooseMiningTool } from '../../dist/body/policies.js';
import { TripPlanner } from '../../dist/body/navigation/planner.js';
import { forecastParkour, verifyParkour } from '../../dist/body/navigation/parkour.js';

const require=createRequire(import.meta.url), data=minecraftData('1.20.1');
const Block=require('prismarine-block')('1.20.1'), {Physics,PlayerState}=require('prismarine-physics');
const prototype=Object.getOwnPropertyDescriptors(pathfinder.Movements.prototype);
const {TerrainView,StanceGraph,GoalSet,WorldGeometry,Goals,NavigationEngine,NavigationMovements,Executor,EntityIndex,
  routeSpec,TripMemory,StuckWatchdog,createGuardedPhysicsPlugin,Locomotion}=await import('../../dist/body/navigation/index.js');
const {navigationGoal}=await import('../../dist/body/navigation/goals.js');
const {installDismountFix}=await import('../../dist/body/navigation/dismount-physics.js');
const {admitDigWithQuote,breakable,naturalScaffolds,startMove,toolAdmits}=await import('../../dist/body/navigation/movements.js');
const {findDrowningBreachCandidates}=await import('../../dist/body/reflex/breath-plan.js');
const {groundCorridor}=await import('../../dist/body/navigation/corridor.js');
const v=(x,y=64,z=0)=>new Vec3(x,y,z), key=p=>[p.x,p.y,p.z].join(',');
const wild={mode:'wilderness'}, safe={mode:'safe'};
const xyz=p=>({x:p.x,y:p.y,z:p.z});

// Independent oracle: pinned prismarine block states and player physics, advanced
// one virtual server tick at a time. Only physics may write position or velocity.
class World extends EventEmitter {
  constructor({length=5,width=1,ceiling=72,start=v(.5,64,.5),material=0}={}) {
    super(); Object.assign(this,{length,width,ceiling,material,epoch:1,ms:0,seq:0});
    this.cells=new Map(); this.writes=[]; this.poses=[]; this.inputs=[]; this.gotos=0;
    this.bot=new EventEmitter();
    const bot=this.bot, entity={yaw:0,pitch:0,height:1.8,width:.6,eyeHeight:1.62,onGround:true,effects:{}};
    for (const [field,initial] of [['position',start],['velocity',v(0,0,0)]]) {
      let value=Object.freeze(initial);
      Object.defineProperty(entity,field,{get:()=>value,set:p=>{
        assert.ok(this.inPhysics,'external '+field+' write'); value=Object.freeze(p);
      }});
    }
    Object.assign(bot,{entity,entities:{},version:'1.20.1',registry:data,inventory:{slots:[]},jumpTicks:0,jumpQueued:false,
      blockAt:p=>this.raw(p),pathfinder:{goto:()=>{this.gotos++; assert.fail('uncontrolled goto');}}});
    this.controls=Object.fromEntries(['forward','back','left','right','sneak','jump','sprint'].map(k=>[k,false]));
    bot.setControlState=(k,b)=>{ this.inputs.push([this.ms,k,b]); this.controls[k]=b; };
    bot.clearControlStates=()=>{ for (const k in this.controls) this.controls[k]=false; };
    bot.lookAt=p=>{ const at=bot.entity.position; bot.entity.yaw=Math.atan2(at.x-p.x,at.z-p.z); };
    this.physics=Physics(data,{getBlock:p=>this.raw(p)});
    bot.physics=this.physics;
    this.terrain=new TerrainView(bot,data);
    this.policy=new BlockWritePolicy();
    this.verifier=new PlacementVerifier(this,{timeoutMs:12,digConfirmTimeoutMs:12});
    this.host={bot,body:this,terrain:this.terrain,blockPolicy:this.policy,worldProfile:'local',verifier:this.verifier,
      dimension:()=>'overworld',rawBlock:p=>this.raw(p),sendDig:b=>this.dig(b),useDoor:p=>this.use(p),
      now:()=>this.ms,sleep:ms=>this.sleep(ms)};
    this.engine=new NavigationEngine(this.host);
    this.ctx={epoch:1,guard(){}};
  }
  raw(p) {
    const pos=v(Math.floor(p.x),Math.floor(p.y),Math.floor(p.z)), k=key(pos);
    const id=this.cells.has(k)?this.cells.get(k):data.blocksByName[(pos.x<0 || pos.x>=this.length || pos.z<0 ||
      pos.z>=this.width || pos.y>=this.ceiling || pos.y<64)?'bedrock':'air'].defaultState;
    if (id===null) return null;
    const b=Block.fromStateId(id,0); b.position=pos; return b;
  }
  put(p,name,props={}) {
    if (name===null) { this.cells.set(key(p),null); return; }
    const base=Block.fromStateId(data.blocksByName[name].defaultState,0);
    this.cells.set(key(p),Block.fromProperties(name,{...base.getProperties(),...props},0).stateId);
  }
  receipt(p) {
    const b=this.raw(p);
    this.emit('serverBlock',{epoch:1,pos:xyz(p),state:b.name,stateId:b.stateId,properties:b.getProperties()});
  }
  dig(b) {
    this.writes.push(['dig',key(b.position)]);
    this.put(b.position,'air');
    if (!this.predictionOnly) this.receipt(b.position);
  }
  use(p) {
    const b=this.raw(p); this.writes.push(['use',key(p)]);
    this.put(p,b.name,{...b.getProperties(),open:true}); this.receipt(p);
    if (b.name.endsWith('_door')) {
      const q=v(p.x,p.y+(b.getProperties().half==='upper'?-1:1),p.z), other=this.raw(q);
      this.put(q,b.name,{...other.getProperties(),open:true}); this.receipt(q);
    }
  }
  authoritativeCount(name) { return name==='dirt'?this.material:(this.stock?.[name]??0); }
  authoritativeInventorySeq() { return this.seq; }
  async preparePlacement(packet,ctx) {
    ctx.guard(); this.bot.setControlState('jump',true);
    for (let i=0;i<10 && this.bot.entity.position.y<packet.pos.y+1;i++) await this.sleep(50);
    assert.ok(this.bot.entity.position.y>=packet.pos.y+1);
    return ()=>this.bot.setControlState('jump',false);
  }
  sendPlacement(packet,ctx) {
    ctx.guard(); this.writes.push(['place',key(packet.pos)]);
    this.put(packet.pos,packet.block); this.receipt(packet.pos);
    if (!this.noDebit) { this.material--; this.emit('serverInventory',{epoch:1,seq:++this.seq}); }
  }
  async sleep(ms) {
    for (let n=0;n<ms;n+=50) {
      this.ms+=50; this.onTick?.();
      if (!this.freeze) {
        this.inPhysics=true;
        try { this.physics.simulatePlayer(new PlayerState(this.bot,this.controls),{getBlock:p=>this.raw(p)}).apply(this.bot); }
        finally { this.inPhysics=false; }
      }
      this.poses.push(this.bot.entity.position.clone());
      this.bot.emit('physicsTick');
    }
  }
  edges(from=v(0),spec=safe,goal=Goals.stand(v(4))) {
    const s=routeSpec(spec);
    const moves=new NavigationMovements({terrain:this.terrain.cached(),spec:s,blockPolicy:this.policy,worldProfile:'local',
      dimension:'overworld',goal,scaffold:this.material?'dirt':null,scaffoldCount:this.material,memory:this.engine.memory,entities:new EntityIndex(),
      hasTool:b=>toolAdmits(this.host,b)});
    return [...moves.neighbors(moves.graph.identify(from))].filter(Boolean);
  }
  go(p,spec=safe) { return this.engine.run(Goals.stand(p),spec,this.ctx); }
  protect(min,max=min) { this.policy.addProtectedRegion({id:'home',worldProfile:'local',dimension:'overworld',min,max}); }
}
const reached=r=>assert.equal(r.reached,true,JSON.stringify(r));
const none=(w,type)=>assert.equal(w.writes.filter(([op])=>op===type).length,0);

test('complex terrain: the y=80→88 cliff commits only an affordable complete ascent',async()=>{
  for (const material of [8,4]) {
    const w=new World({length:4,ceiling:95,start:v(.5,80,.5),material});
    w.put(v(0,79),'stone');
    for (let x=1;x<4;x++) for (let y=64;y<88;y++) w.put(v(x,y),'stone');
    const result=await w.go(v(2,88),{mode:'wilderness',maxPlace:8,maxBreak:0,allowBridge:false});
    if (material===8) {
      reached(result);
      assert.equal(result.effects,'confirmed');
      assert.ok(result.edits.placed>=7 && result.edits.placed<=8);
    } else {
      assert.equal(result.reached,false,JSON.stringify(result));
      assert.equal(result.edits.placed,0);
      none(w,'place');
    }
  }
});

test('complex terrain: safe clears natural foliage only within its explicit budget and policy',async()=>{
  for (const [budget,protectedBlock,geometry] of [[2,false,'oak_leaves'],[0,false,'oak_leaves'],
    [2,true,'oak_leaves'],[2,false,'farmland']]) {
    const w=new World({ceiling:66,length:5});
    w.put(v(1),'oak_leaves');w.put(v(1,65),geometry);
    if (protectedBlock) w.protect(v(1,65));
    const r=await w.go(v(4),{mode:'safe',maxBreak:budget,maxPlace:0});
    if (budget && !protectedBlock && geometry==='oak_leaves') {
      reached(r);assert.equal(r.edits.broken,2);
    } else { assert.equal(r.reached,false);none(w,'dig'); }
  }
  const detour=new World({length:5,width:3,ceiling:66,start:v(.5,64,1.5)});
  for (const y of [64,65]) detour.put(v(1,y,1),'oak_leaves');
  reached(await detour.go(v(4,64,1),{mode:'safe',maxBreak:2,maxPlace:0}));
  assert.deepEqual(detour.writes,[]);
});

test('complex terrain: safe shore foothold is supported, receipt-confirmed, and never displaces water',async()=>{
  for (const limit of [1,0]) {
    const w=new World({length:4,material:1,ceiling:72});
    w.put(v(0),'water');
    w.put(v(1,63),'air');
    for (const x of [2,3]) for (const y of [64,65]) w.put(v(x,y),'stone');
    w.preparePlacement=async packet=>{
      assert.equal(packet.pose.jumping,false);
      assert.equal(w.raw(packet.pos).name,'air');
      assert.equal(w.raw(packet.pose.support).name,'stone');
    };
    const r=await w.engine.shortStep(Goals.dryShore(v(1,65)),{maxPlace:limit,maxDropDown:0},w.ctx);
    if (limit) {
      reached(r);assert.equal(r.edits.placed,1);
      reached(await w.engine.run(Goals.dryShore(v(2,66)),safe,w.ctx));
    }
    else { assert.equal(r.reached,false);none(w,'place'); }
    assert.equal(w.raw(v(0)).name,'water');
  }
});

test('complex terrain: loaded 32-block first verified segment and planning slices',async t=>{
  const segments=[], slices=[];
  for (let i=0;i<25;i++) {
    const w=new World({length:36,width:5,start:v(.5,64,2.5)});
    w.bot.food=20;
    const r=await w.engine.run(Goals.stand(v(32,64,2)),safe,{...w.ctx,
      onPlanningSlice:ms=>{if(i>4)slices.push(ms);}});
    reached(r);
    if(i>4) segments.push(r.timing.firstSegmentMs);
  }
  const at=(a,p)=>a.sort((x,y)=>x-y)[Math.ceil(a.length*p)-1];
  const p95=at(segments,.95), p99=at(slices,.99);
  t.diagnostic(`20 verified legs: first segment p95=${p95.toFixed(3)}ms; ${slices.length} slices p99=${p99.toFixed(3)}ms`);
  assert.ok(p95<=100,p95);
  assert.ok(p99<=8,p99);
});

test('B01 | eight actual snow states: clearance, step, jump and full-height landing',async()=>{
  for (let layers=1;layers<=8;layers++) {
    const w=new World(); w.put(v(1),'snow',{layers});
    const b=w.terrain.at(v(1));
    assert.equal(b.properties.layers,layers); assert.equal(b.maxY,(layers-1)/8);
    assert.deepEqual(w.terrain.describe({stateId:b.stateId}).shapes,b.shapes);
    const edge=w.edges().find(m=>m.x===1 && m.y===64+b.maxY);
    assert.equal(edge?.kind,b.maxY>.6?'jump':'walk');
    assert.equal(w.terrain.canStepBetween(v(0),edge,{jump:false}),b.maxY<=.6);
    reached(await w.go(v(2)));
  }
  const w=new World(); w.put(v(1),'snow_block');
  assert.ok(w.edges().some(m=>m.x===1 && m.y===65 && m.kind==='jump')); reached(await w.go(v(2)));
});

test('B02 | leaf-shrouded trunk: only wilderness clears leaves; missing receipt stops the next cut',async()=>{
  const tunnel=()=>{ const w=new World({ceiling:66}); w.put(v(1),'oak_leaves'); w.put(v(1,65),'oak_leaves');
    w.put(v(4),'oak_log'); return w; };
  const a=tunnel(); assert.equal((await a.go(v(3))).reached,false); assert.deepEqual(a.writes,[]);
  const b=tunnel(), r=await b.go(v(3),wild); reached(r); assert.equal(r.edits.broken,2); assert.equal(b.gotos,0);
  const c=tunnel(); c.predictionOnly=true;
  const u=await c.go(v(3),wild); assert.equal(u.reason,'unconfirmed_edit'); assert.equal(u.effects,'unknown'); assert.equal(c.writes.length,1);
  const d=tunnel(); assert.equal((await d.go(v(3),{...wild,maxBreak:1})).reached,false); assert.ok(d.writes.length<=1);
});

test('V4 | expected dig receipts keep the planned suffix; a foreign obstruction stops the next write',async()=>{
  for (const obstruction of [false,true]) {
    const w=new World({length:6,ceiling:66});
    w.put(v(1),'oak_leaves');w.put(v(3,65),'oak_leaves');
    const dig=w.dig.bind(w);
    w.dig=b=>{
      dig(b);
      if (obstruction && b.position.x===1) {w.put(v(4),'bedrock');w.receipt(v(4));}
    };
    const r=await w.go(v(5),wild);
    if (obstruction) {
      assert.equal(r.reached,false);
      assert.deepEqual(w.writes,[['dig','1,64,0']]);
      assert.equal(r.edits.broken,1);
      assert.equal(r.pendingWrite,null);
    } else {
      reached(r);
      assert.deepEqual(w.writes,[['dig','1,64,0'],['dig','3,65,0']]);
      assert.equal(r.timing.searches,1);
    }
  }
});

test('V5 | ordinary navigation ignores avoidDropZones and proceeds cleanly without drop-zone detours',async()=>{
  const w=new World({length:6,width:3});
  w.avoidDropZones=()=>[{pos:v(2.5,64.2,.5),radius:.35}];
  const r=await w.go(v(5),safe);
  reached(r);assert.deepEqual(w.writes,[]);
  assert.ok(w.poses.some(p=>Math.abs(p.x-2.5)<.5));
});

test('B03 | three wooden interactions, two iron refusals, floor trapdoor and protected door',async()=>{
  const doorway=(name,open=false)=>{
    const w=new World({ceiling:66});
    if (name.endsWith('_door')) {
      for (const [i,half] of ['lower','upper'].entries()) w.put(v(1,64+i),name,{facing:'east',half,open});
    } else if (name.endsWith('trapdoor')) w.put(v(1,65),name,{half:'bottom',facing:'north',open});
    else w.put(v(1),name,{facing:'east',open});
    return w;
  };
  for (const name of ['oak_door','oak_fence_gate','oak_trapdoor']) {
    const w=doorway(name); reached(await w.go(v(3),wild)); assert.equal(w.writes.length,1); assert.equal(w.writes[0][0],'use');
    assert.equal(w.gotos,0); assert.ok(!Object.values(w.controls).some(Boolean));
    reached(await w.go(v(0),wild)); assert.equal(w.writes.length,1);
  }
  for (const name of ['iron_door','iron_trapdoor']) {
    const w=doorway(name); assert.equal((await w.go(v(3),wild)).reached,false); assert.deepEqual(w.writes,[]);
  }
  const w=doorway('oak_door'); w.protect(v(1,65)); assert.equal((await w.go(v(3),wild)).reason,'zone_denied'); none(w,'use');
  const f=new World(); f.put(v(0,63),'oak_trapdoor',{half:'top',open:false});
  const ex=new Executor(f.host,routeSpec(wild),{...f.ctx,dimension:'overworld'},{opened:0});
  await assert.rejects(ex.open(v(0,63)),{reason:'changed'}); none(f,'use');
});

test('B04 | wading, deep swimming, bounded dives, bank exit, ice and lava',async()=>{
  const w=new World(); w.put(v(1),'water'); reached(await w.go(v(2)));
  const lake=new World();
  for(let x=1;x<=3;x++) for(let y=61;y<=64;y++) lake.put(v(x,y),'water');
  reached(await lake.go(v(2,62))); assert.ok(lake.inputs.some(([,k,b])=>k==='jump' && !b));
  reached(await lake.go(v(3,64))); reached(await lake.go(v(4)));
  assert.ok(lake.edges(v(2,63)).some(e=>e.kind==='swim_up'));
  assert.ok(!lake.edges(v(2,64)).some(e=>e.kind==='swim_up'));
  assert.equal(lake.terrain.hasBodyClearance(v(2),64) && lake.terrain.at(v(2,65)).isAir,true);
  for(const cover of ['ice','stone',null]) {
    lake.put(v(2,65),cover); assert.equal(lake.terrain.hasBodyClearance(v(2),64),false);
    assert.ok(!lake.edges(v(2,63)).some(e=>e.kind==='swim_up'));
  }
  const cliff=new World();
  for(let y=58;y<=64;y++) cliff.put(v(1,y),y<=60?'water':'air');
  for (const y of [60,61]) cliff.put(v(2,y),'air'); // Loaded dry outlet from the pool.
  assert.ok(cliff.edges().some(e=>e.kind==='dive' && e.y===60)); reached(await cliff.go(v(1,60)));
  cliff.put(v(1,59),'stone'); assert.ok(!cliff.edges().some(e=>e.kind==='dive'));
  const shallow=new World();
  for(let y=61;y<=64;y++) shallow.put(v(1,y),y===61?'water':'air');
  assert.ok(!shallow.edges().some(e=>e.x===1),'shallow water must not produce a land-drop bypass');
  shallow.put(v(1,60),'stone_slab',{waterlogged:true,type:'double'});
  assert.ok(!shallow.edges().some(e=>e.x===1),'waterlogged solid is not a second block of water');
  const lava=new World(); lava.put(v(1),'lava'); assert.equal(lava.terrain.at(v(1)).isWater,false);
  assert.ok(!lava.edges().some(e=>e.x===1)); assert.equal((await lava.go(v(2))).reached,false);
  const abyss=new World();
  for(let y=55;y<=64;y++) abyss.put(v(1,y),y<=57?'water':'air');
  assert.ok(!abyss.edges().some(e=>e.kind==='dive'));
});

test('B05 | 0.6 x 1.8 body under slabs, upside-down stairs and trapdoors; fences are not floors',()=>{
  const w=new World(), p=v(1);
  for(const [name,props] of [['stone_slab',{type:'top'}],['oak_stairs',{half:'top'}],['oak_trapdoor',{half:'bottom',open:false}]]) {
    w.put(v(1,65),name,props); assert.equal(w.terrain.hasBodyClearance(p),false);
    assert.ok(!w.edges().some(e=>e.x===1 && e.y===64));
  }
  w.put(v(1,65),'air');
  for(const [type,height] of [['bottom',.5],['top',1],['double',1]]) {
    w.put(p,'stone_slab',{type,waterlogged:false}); const b=w.terrain.at(p);
    assert.equal(b.maxY,height); assert.equal(b.properties.type,type); assert.ok(w.terrain.hasBodyClearance(p,64+height));
  }
  for(const name of ['oak_fence','cobblestone_wall']) {
    w.put(p,name); assert.ok(w.terrain.at(p).maxY>1); assert.equal(w.terrain.at(p).isSolidFloor,false);
  }
  assert.equal(w.terrain.describe({name:'oak_trapdoor',properties:{open:true,half:'top',waterlogged:true}}).isWater,true);
  w.put(p,null); assert.equal(w.terrain.at(p).loaded,false); assert.equal(w.terrain.clearRay(v(.5,64.5,.5),v(2.5,64.5,.5)),false);
});

test('B06 | entity AABB: detour, yield, permanently blocked corridor',async()=>{
  const add=w=>{w.bot.entities.mob={position:v(1.5,64,.5),width:.8,height:1.9,type:'mob'};return w;};
  const a=add(new World({width:3})); reached(await a.go(v(3))); assert.ok(a.poses.some(p=>p.z>1));
  const b=add(new World()); b.onTick=()=>{ if(b.ms===200) delete b.bot.entities.mob; };
  reached(await b.go(v(3))); assert.ok(b.poses.slice(0,3).every(p=>p.x===.5));
  const c=add(new World()), r=await c.go(v(3)); assert.equal(r.reason,'blocked_entity'); assert.ok(r.pos.x<1);
});

test('B07 | U-shaped cul-de-sac, directed goal scope, capacity and neighbouring packet invalidation',async()=>{
  const w=new World({width:5,length:6,start:v(1.5,64,2.5),ceiling:66});
  for (const [x,z] of [[1,1],[2,1],[3,1],[3,2],[3,3],[2,3],[1,3]]) {
    w.put(v(x,64,z),'bedrock');w.put(v(x,65,z),'bedrock');
  }
  reached(await w.go(v(4,64,2))); assert.ok(w.poses.some(p=>p.x<1));
  const a=new World(), [edge]=a.edges(), from=v(0), mem=a.engine.memory;
  mem.scope(1,'overworld'); mem.remember(from,edge,edge.signature);
  assert.ok(!a.edges().some(e=>e.hash===edge.hash)); assert.ok(!mem.has(edge,from,edge.signature));
  mem.serverBlock({epoch:0,pos:edge}); assert.ok(mem.has(from,edge,edge.signature));
  mem.serverBlock({epoch:1,pos:v(1,65)}); assert.ok(a.edges().some(e=>e.hash===edge.hash));
  const m=new TripMemory(); m.scope(1,'overworld');
  for(let i=0;i<257;i++) m.remember(from,v(i),'s');
  assert.equal(m.edges.size,256); assert.ok(!m.has(from,v(0),'s')); assert.ok(m.has(from,v(1),'s'));
  assert.ok(!m.has(from,v(1),'new revision'));
  assert.ok(!m.has(from,v(1),'s','different goal'));
  m.scope(1,'nether'); assert.equal(m.edges.size,0); m.remember(from,edge,'s'); m.scope(2,'nether'); assert.equal(m.edges.size,0);
});

test('B08 | enclosed destination: observed safe frontier, bounded exit, unloaded and interruption',async t=>{
  const w=new World({ceiling:66}); for(let y=64;y<=65;y++) w.put(v(3,y),'bedrock');
  const r=await w.go(v(4)); assert.equal(r.reason,'no_path'); assert.equal(r.reached,false); assert.equal(r.partial,true);
  assert.equal(r.basis,'observed_pose'); assert.equal(Math.floor(r.frontier.x),0); assert.equal(r.frontier.y,64);
  assert.deepEqual(r.pos,r.frontier); assert.ok(w.ms<30000);
  const u=new World(); u.put(v(1),null); assert.equal((await u.go(v(3))).reason,'unloaded');
  const c=new World(), abort=new AbortController(); c.ctx.signal=abort.signal;
  c.onTick=()=>abort.abort(); assert.equal((await c.go(v(3))).reason,'interrupted');
  assert.ok(!Object.values(c.controls).some(Boolean));
  const changing=new World({length:10,width:2,ceiling:66});
  changing.onTick=()=>{
    if(changing.ms===100) for(const y of [64,65]) { changing.put(v(4,y),'bedrock'); changing.receipt(v(4,y)); }
  };
  reached(await changing.go(v(8))); assert.ok(changing.poses.some(p=>p.z>1)); none(changing,'dig');
  // Charge a deterministic CPU cost per voxel read. Start with a certified
  // incomplete prefix while the suffix searches from its committed endpoint.
  const long=new World({length:32}), raw=long.raw.bind(long), statuses=[];
  let searchClock=0, firstMotion;
  t.mock.method(performance,'now',()=>searchClock);
  long.raw=p=>{searchClock+=.025;return raw(p);};
  long.ctx.onSearch=e=>statuses.push(e.status);
  const tick=long.host.sleep;
  long.host.sleep=async ms=>{
    firstMotion??={prefix:statuses.includes('prefix'),done:statuses.includes('goal')};
    await tick(ms);await new Promise(resolve=>setImmediate(resolve));
  };
  const continuation=await long.go(v(30),{firstSegmentMs:2});
  reached(continuation); assert.deepEqual(firstMotion,{prefix:true,done:false});
  assert.ok(statuses.includes('goal'));assert.ok(continuation.timing.prefixes>0);
});

test('B09 | wilderness policy: no dig/place packets inside protected cells, including a late veto',async()=>{
  const a=new World({ceiling:66}); a.put(v(1),'oak_leaves'); a.protect(v(1));
  assert.equal((await a.go(v(3),wild)).reason,'zone_denied'); assert.deepEqual(a.writes,[]);
  const b=new World({length:1,width:2,material:4}); b.protect(v(0));
  assert.equal((await b.go(v(0,65),wild)).reason,'zone_denied'); assert.deepEqual(b.writes,[]);
  const c=new World({length:1,width:2,material:4});
  c.onTick=()=>{ if(c.ms===50)c.protect(v(0)); };
  assert.equal((await c.go(v(0,65),wild)).reason,'zone_denied'); assert.deepEqual(c.writes,[]);
  const s=routeSpec({mode:'wilderness',maxBreak:999,maxPlace:999}); assert.ok(Object.isFrozen(s));
  assert.deepEqual([s.maxBreak,s.maxPlace,s.firstSegmentMs],[32,32,65]);
  assert.equal(routeSpec({mode:'safe',maxBreak:5}).maxBreak,2);
});

test('B10 | wall-clock watchdog, L0 controls, verified and settled survival pillars',async()=>{
  let n=0; const watch=new StuckWatchdog({now:()=>n}), p=v(0);
  assert.equal(watch.sample(p,true),false); n=750; assert.equal(watch.sample(p,true),false);
  n=1500; assert.equal(watch.sample(p,true),true);
  watch.sample(p,false); n+=6000; assert.equal(watch.sample(p,false),false);
  assert.equal(watch.sample(p,true),false); n+=750; watch.pullback(); assert.equal(watch.sample(v(1),true),false);
  n+=750; watch.pullback(); assert.equal(watch.sample(v(2),true),true);
  const a=new World(); a.freeze=true;
  a.onTick=()=>{ if (a.controls.jump) a.freeze=false; };
  reached(await a.go(v(2))); const recovery=a.inputs.find(([,k,b])=>k==='jump' && b);
  assert.ok(recovery[0]>=350 && recovery[0]<800); assert.deepEqual(a.writes,[]);
  const b=new World({length:1,width:2,material:2}); const r=await b.go(v(0,66),wild); reached(r);
  assert.equal(r.edits.placed,2); assert.equal(b.material,0); assert.equal(b.bot.entity.onGround,true); assert.equal(b.gotos,0);
  const c=new World({length:1,width:2,material:2}); c.noDebit=true;
  const failure=await c.go(v(0,66),wild); assert.equal(failure.reason,'unconfirmed_edit'); assert.equal(failure.effects,'unknown');
  assert.equal(c.writes.length,1);
  const d=new World({length:1,width:2}); assert.equal((await d.go(v(0,65),wild)).reason,'missing_scaffold');
  const e=new World({length:1,material:2}); assert.equal((await e.go(v(0,65))).reached,false); none(e,'place');
});

test('B11 | installed Mineflayer physics emits ticks only after a live dismount',t=>{
  assert.equal(require('mineflayer/package.json').version,'4.39.0');
  let tick,now=0; t.mock.method(global,'setInterval',fn=>{tick=fn;return 123;});
  t.mock.method(performance,'now',()=>now);
  const w=new World(), bot=new EventEmitter(), client=Object.assign(new EventEmitter(),{state:'play',write(){}});
  Object.assign(bot,{_client:client,registry:data,version:'1.20.1',inventory:{slots:[]},blockAt:p=>w.raw(p),
    supportFeature:data.supportFeature,entity:{position:v(.5,64,.5),velocity:v(0,0,0),effects:{},yaw:0,pitch:0},isAlive:true});
  createGuardedPhysicsPlugin()(bot,{physicsEnabled:true});
  let ticks=0; bot.on('physicsTick',()=>ticks++);
  const pump=()=>{const before=ticks;now+=55;tick();return ticks-before;};
  bot.emit('login'); client.emit('position',{...xyz(v(.5,64,.5)),flags:0,yaw:0,pitch:0,teleportId:1});
  assert.ok(pump()>0);
  bot.vehicle={}; bot.emit('mount'); assert.equal(pump(),0);
  bot.vehicle=null; bot.emit('dismount'); bot.setControlState('forward',true); assert.ok(pump()>0); assert.notEqual(bot.entity.position.z,.5);
  for (const reset of ['death','respawn','login','start_configuration']) {
    bot.vehicle={}; bot.emit('mount'); (reset==='start_configuration'?client:bot).emit(reset);
    bot.vehicle=null; bot.emit('dismount'); assert.equal(pump(),0,reset);
  }
  bot.emit('mount'); bot.isAlive=false; bot.emit('dismount'); assert.equal(pump(),0); bot.emit('end');
});

test('B12 | a single A* selects maximum reachable face coverage; imports and dispatch are isolated',async()=>{
  assert.deepEqual(Object.getOwnPropertyDescriptors(pathfinder.Movements.prototype),prototype);
  const w=new World({length:10,width:2,ceiling:67});
  const targets=[v(1,64,1),v(7,64,1),v(20,64,1)];
  for(const p of targets)w.put(p,'oak_log');
  const goal=Goals.reachFace(targets,'dig',w.terrain);
  assert.equal(goal.coverage(v(0)),1);
  const r=await w.engine.run(goal,safe,w.ctx); reached(r);
  assert.equal(goal.coverage(v(Math.floor(r.pos.x),r.pos.y,Math.floor(r.pos.z))),2);
  assert.equal(r.timing.searches,1); assert.equal(w.gotos,0);
  assert.equal(r.diagnosis.exactCoverage,true);
  assert.ok(r.timing.expanded<20,'far disjoint faces must not force exhausting the graph');
  assert.ok(Goals.pickup(v(1)).isEnd(v(0))); assert.ok(Goals.away(v(0),3).isEnd(v(4)));
});

test('B13 | water-surface bobbing stance, 1-block shallow water climb and prepareDig before sendDig',async()=>{
  const bob=new World({start:v(.5,65.08,.5)});
  bob.put(v(0,64,0),'water'); bob.bot.entity.onGround=false;
  const ex=new Executor(bob.host,routeSpec(safe),bob.ctx,{broken:0,placed:0,opened:0});
  assert.deepEqual(ex.stance(),{x:0,y:64,z:0});

  const slope=new World({length:3,start:v(.5,64,.5)});
  slope.put(v(0,64,0),'water'); slope.put(v(1,64,0),'stone'); slope.put(v(1,65,0),'water');
  const mv=new NavigationMovements({terrain:slope.terrain,spec:routeSpec(safe),blockPolicy:slope.policy,
    worldProfile:'local',dimension:'overworld',goal:Goals.stand(v(2,65,0))});
  const swimUp=[...mv.neighbors(mv.graph.identify({x:0,y:64,z:0}))].filter(Boolean).find(m=>m.x===1 && m.y===65 && m.z===0);
  assert.equal(swimUp?.motion,'swim_up');

  const rock=new World({length:3,ceiling:66}); rock.put(v(1,64,0),'stone');rock.stock={wooden_pickaxe:1};
  const order=[];
  rock.host.prepareDig=async b=>{ order.push(['prepare',b.name]); };
  const origSend=rock.host.sendDig;
  rock.host.sendDig=b=>{ order.push(['send',b.name]); return origSend(b); };
  reached(await rock.go(v(2),wild));
  assert.deepEqual(order,[['prepare','stone'],['send','stone']]);
});

test('B14 | an exact 4.5-block click is legal but not a robust search stop',()=>{
  const w=new World({length:9}), t=w.terrain, g=new WorldGeometry(t), stand=v(0,64.875), target=v(5,66);
  w.put(v(0),'snow',{layers:8});w.put(target,'stone');
  const pose=WorldGeometry.pose({position:v(.5,stand.y,.5)});
  assert.ok(g.hit('dig',pose,target));
  assert.equal(g.hit('dig',{...pose,feet:v(.32,stand.y,.5)},target),null);
  assert.equal(Goals.reachFace([target],'dig',t).coverage(stand),0);
  assert.ok(g.plan('dig',v(1),target));
});

test('B15 | path excavation cost uses the same real block timing and tier policy as equipment',()=>{
  const w=new World({ceiling:66}), p=v(1);w.put(p,'stone');
  const assess=items=>chooseMiningTool({block:w.raw(p),items});
  const tool={type:data.itemsByName.iron_pickaxe.id,name:'iron_pickaxe',slot:36,enchants:[]};
  const hand=assess([]), pick=assess([tool]);
  assert.equal(pick.item,tool);assert.equal(pick.timeMs,w.raw(p).digTime(tool.type,false,false,false,[],{}));
  assert.ok(pick.costMs<hand.costMs);
  const edges=choice=>{
    const moves=new NavigationMovements({terrain:w.terrain,spec:routeSpec(wild),worldProfile:'local',dimension:'overworld',
      blockPolicy:w.policy,miningCost:()=>choice.costMs,hasTool:()=>!!choice.item});
    return [...moves.neighbors(moves.graph.identify(v(0)))].filter(Boolean);
  };
  const edit=edges(pick).find(n=>n.kind==='dig');
  assert.ok(edit?.cost>pick.costMs,'movement and receipt add to the equipped mining cost');
  assert.ok(!edges(hand).some(n=>n.kind==='dig'),'bare hands are not a high-cost option for hard stone');
  w.put(p,'iron_ore');
  assert.equal(chooseMiningTool({block:w.raw(p),items:[{type:data.itemsByName.wooden_pickaxe.id,name:'wooden_pickaxe',slot:37}],requirePick:true}).reason,'pickaxe_tier');
});

test('B16 | flowing shallows settle on their bed, then move onto a dry bank',async()=>{
  const w=new World({length:6,width:3,start:v(.5,64,1.5)});
  for(let x=1;x<4;x++) for(let z=0;z<3;z++) w.put(v(x,64,z),'water',{level:z*2});
  reached(await w.go(v(2,64,1)));
  assert.equal(w.bot.entity.onGround,true);assert.ok(w.poses.some(p=>Math.abs(p.z-1.5)>.01));
  reached(await w.go(v(5,64,1)));assert.equal(w.bot.entity.isInWater,false);
  assert.equal(w.inputs.some(([,k,on])=>k==='sneak'&&on),false);
});

test('B17 | ice-covered water escapes via a lateral vent, not into ice or an unloaded head cell',async()=>{
  const w=new World({length:6,width:1,start:v(1.5,62,.5)});
  for(let x=1;x<=4;x++) for(let y=60;y<=64;y++) w.put(v(x,y),'water');
  for(let x=1;x<=3;x++) w.put(v(x,65),'ice');
  w.put(v(1,66),null);w.bot.oxygenLevel=2;
  reached(await w.engine.run(Goals.escape('drowning'),wild,w.ctx));
  assert.ok(w.bot.entity.position.x>3.7);assert.equal(w.writes.length,0);
  const eye=w.bot.entity.position.offset(0,1.62,0);
  assert.equal(w.terrain.breathable(eye),true);
});

test('B18 | hazardous origins can take a bounded exit without a normal stance or a return into hazard',async()=>{
  for(const hazard of ['lava','fire','suffocation']) {
    const w=new World({length:4});w.put(v(0,hazard==='suffocation'?65:64),hazard==='suffocation'?'stone':hazard);
    const ex=new Executor(w.host,routeSpec(safe),w.ctx,{broken:0,placed:0,opened:0});
    assert.equal(ex.stance(),null);
    reached(await w.engine.run(Goals.escape(hazard),wild,w.ctx));
    assert.equal(w.writes.length,0);assert.ok(w.bot.entity.position.x>1);
    assert.equal((await w.go(v(0))).reached,false);
  }
});

test('B19 | a forced server position supersedes a pending edge before arrival is accepted',async()=>{
  const w=new World({length:7,width:3}), target=v(5,64,0);
  let corrected=false;
  w.onTick=()=>{
    if(!corrected && w.ms>=100){
      corrected=true;w.inPhysics=true;w.bot.entity.position=v(.5,64,2.5);w.bot.entity.velocity=v(0,0,0);w.inPhysics=false;
      w.bot.emit('forcedMove');
    }
  };
  reached(await w.go(target));assert.equal(corrected,true);
  assert.equal(key(w.bot.entity.position.floored()),key(target));assert.equal(w.writes.length,0);
});

test('B20 | the entity reach-band and away goals read the live target, and disappearance ends a chase',async()=>{
  const w=new World({length:8,width:2}), bot=w.bot;
  let target={position:v(2.5,64,.5),height:1.8,width:.6};
  const engage=Goals.entityBand(()=>target,w.terrain,{min:1,max:2.5}), away=Goals.retreatFrom(()=>target,3);
  assert.equal(engage.atPose(bot.entity),true);assert.equal(away.atPose(bot.entity),false);
  target.position=v(6.5,64,.5);assert.equal(engage.atPose(bot.entity),false);assert.equal(away.atPose(bot.entity),true);
  w.onTick=()=>{target=null;};
  const r=await w.engine.run(engage,safe,w.ctx);assert.equal(r.reason,'target_gone');
  assert.equal(r.reached,false);assert.equal(w.writes.length,0);
});

test('B21 | deep-water airRoute step-ascent, source.ownOxygenLevel, and findHazardExit lava->water escape',async()=>{
  // 1. Deep ocean >8 blocks deep: airRoute returns upward partial route instead of null and escape ascends to surface
  const ocean=new World({length:2,width:1,ceiling:72,start:v(.5,52,.5)});
  for(let y=51;y<=64;y++) ocean.put(v(0,y),'water');
  ocean.ownOxygenLevel=()=>2;
  ocean.bot.oxygenLevel=20; // stale bot.oxygenLevel must be overridden by source.ownOxygenLevel()
  const loc=new Locomotion({t:ocean.terrain,bot:ocean.bot,source:ocean});
  assert.equal(loc.hazard(),'drowning');
  const route=loc.airRoute();
  assert.ok(Array.isArray(route) && route.length>0);
  assert.ok(route.at(-1).y>52 && route.every(e=>e.motion==='swim_up'));
  const drownExit=loc.findHazardExit('drowning');
  assert.ok(drownExit && drownExit.y>52 && drownExit.motion==='swim_up');
  reached(await ocean.engine.run(Goals.escape('drowning'),safe,ocean.ctx));
  assert.equal(ocean.terrain.breathable(ocean.bot.entity.position.offset(0,1.62,0)),true);

  // 2. Lava surrounded by walls on three sides and breathable water on +x across dy=[0,1,-1]
  const pit=new World({length:3,width:3,start:v(1.5,64,1.5)});
  pit.put(v(1,64,1),'lava');
  for(const [x,z] of [[0,1],[1,0],[1,2]]) for(const y of [64,65]) pit.put(v(x,y,z),'bedrock');
  pit.put(v(2,63,1),'water'); pit.put(v(2,64,1),'water'); // deep breathable water adjacent to lava
  const pitEx=new Executor(pit.host,routeSpec(safe),pit.ctx,{broken:0,placed:0,opened:0});
  const exit=pitEx.motion.findHazardExit('lava');
  assert.deepEqual(exit,{pos:{x:2,y:64,z:1},y:64,motion:'swim_horiz'});
  reached(await pit.engine.run(Goals.escape('lava'),safe,pit.ctx));
  assert.equal(pitEx.motion.hazard(),null);
});

test('B22 | installDismountFix handles 1.20.1 set_passengers dismount, vehicle entityGone, and vehicle switch',t=>{
  let tick,now=0; t.mock.method(global,'setInterval',fn=>{tick=fn;return 123;});
  t.mock.method(performance,'now',()=>now);
  const w=new World(), bot=new EventEmitter(), client=Object.assign(new EventEmitter(),{state:'play',write(){}});
  const boat={id:42,passengers:[]}, raft={id:43,passengers:[]};
  const entity={id:1,position:v(.5,64,.5),velocity:v(0,0,0),effects:{},yaw:0,pitch:0,vehicle:null};
  Object.assign(bot,{_client:client,registry:data,version:'1.20.1',inventory:{slots:[]},blockAt:p=>w.raw(p),
    supportFeature:data.supportFeature,entity,entities:{1:entity,42:boat,43:raft},isAlive:true,vehicle:null});
  createGuardedPhysicsPlugin()(bot,{physicsEnabled:true});
  assert.equal(installDismountFix(bot),bot); // idempotent re-install
  let ticks=0, dismounts=[];
  bot.on('physicsTick',()=>ticks++);
  bot.on('dismount',v=>dismounts.push(v));
  const pump=()=>{const before=ticks;now+=55;tick();return ticks-before;};
  bot.emit('login'); client.emit('position',{...xyz(v(.5,64,.5)),flags:0,yaw:0,pitch:0,teleportId:1});
  assert.ok(pump()>0);

  // Mount via set_passengers -> empty set_passengers dismounts without Mineflayer dropping bot.vehicle
  boat.passengers.push(entity); entity.vehicle=boat; bot.vehicle=boat; bot.emit('mount');
  client.emit('set_passengers',{entityId:42,passengers:[1]});
  assert.equal(pump(),0);
  client.emit('set_passengers',{entityId:42,passengers:[]});
  assert.equal(bot.vehicle,null); assert.equal(entity.vehicle,null); assert.equal(boat.passengers.length,0);
  assert.equal(dismounts.length,1); assert.equal(dismounts[0],boat);
  bot.setControlState('forward',true); assert.ok(pump()>0);

  // Vehicle swap: mount raft (43) before old boat (42) sends empty passengers -> must NOT clear raft
  boat.passengers.push(entity); entity.vehicle=boat;
  client.emit('set_passengers',{entityId:42,passengers:[1]});
  bot.vehicle=raft; entity.vehicle=raft; raft.passengers=[entity]; bot.emit('mount');
  client.emit('set_passengers',{entityId:42,passengers:[]});
  assert.equal(bot.vehicle,raft);

  // entityGone on bot clears vehicle and re-enables physics
  bot.emit('entityGone',raft);
  assert.equal(bot.vehicle,null); assert.equal(entity.vehicle,null); assert.equal(dismounts.length,2);
  assert.ok(pump()>0); bot.emit('end');
});

test('B23 | Goals.within fractional point accuracy, Goals.retreatFrom edge replanning, climbables, sneak geometry, and placement reconciliation',async t=>{
  // 1. Goals.within preserves .point, enforces atPose when radius > 0, and reports distance to .point
  const w=new World({length:5,width:2,start:v(.5,64,.5)});
  const frac=Goals.within({x:2.9,y:64,z:.5},.25);
  assert.deepEqual(frac.point,{x:2.9,y:64,z:.5});
  const rFrac=await w.engine.run(frac,safe,w.ctx);
  reached(rFrac);
  assert.ok(rFrac.distance<=.25,JSON.stringify(rFrac));

  // Unreachable fractional tolerance against solid wall must NOT falsely return reached:true
  const walled=new World({length:4,width:1,start:v(2.5,64,.5)});
  walled.put(v(3,64,0),'bedrock'); walled.put(v(3,65,0),'bedrock');
  const tight=await walled.engine.run(Goals.within({x:2.95,y:64,z:.5},.1),safe,walled.ctx);
  assert.equal(tight.reached,false);

  // 2. Goals.retreatFrom starting inside cell whose center satisfies isEnd yet atPose is false replans outward
  const retreatW=new World({length:6,width:1,start:v(3.1,64,.5)});
  const threat={position:v(.5,64,.5)};
  const retreatGoal=Goals.retreatFrom(()=>threat,3);
  assert.equal(retreatGoal.isEnd(v(3,64,0)),true);
  assert.equal(retreatGoal.atPose(retreatW.bot.entity),false);
  const retreatRes=await retreatW.engine.run(retreatGoal,safe,retreatW.ctx);
  reached(retreatRes);
  assert.ok(retreatW.bot.entity.position.x>=3.5);

  // 3. Unified climbables: ladder, vine, scaffolding, and Nether/cave vines all set isClimbable and emit climb edges
  const climbW=new World({length:3,ceiling:70});
  for(const good of ['ladder','vine','scaffolding','twisting_vines','twisting_vines_plant','weeping_vines','weeping_vines_plant','cave_vines','cave_vines_plant']) {
    climbW.put(v(0,64,0),good); climbW.put(v(0,65,0),good);
    assert.equal(climbW.terrain.at(v(0,64,0)).isClimbable,true,good);
    assert.ok(climbW.edges(v(0,64,0)).some(e=>e.motion==='climb' && e.y===65),good);
  }
  for(const bad of ['oak_fence','snow','oak_leaves']) {
    climbW.put(v(0,64,0),bad); climbW.put(v(0,65,0),bad);
    assert.equal(climbW.terrain.at(v(0,64,0)).isClimbable,false,bad);
    assert.ok(!climbW.edges(v(0,64,0)).some(e=>e.motion==='climb'),bad);
  }

  // 4. WorkGeometry plan() and ready() support opts.sneak (crouched eyeHeight=1.27)
  const sneakW=new World({length:5,ceiling:68});
  sneakW.put(v(1,65,0),'stone_slab',{type:'top'}); // y=[65.5,66.0]: blocks standing eye (65.62) to west face of (3,65,0) while crouched eye (65.27) clears below
  sneakW.put(v(3,65,0),'stone');
  const g=new WorldGeometry(sneakW.terrain), targetPlace=v(2,65,0), optsSneak={jump:false,allowSupport:(_,s)=>s.x===3};
  assert.equal(g.plan('place',v(0,64,0),targetPlace,optsSneak),null);
  assert.ok(g.plan('place',v(0,64,0),targetPlace,{...optsSneak,sneak:true}));
  assert.equal(g.ready('place',{feet:v(.5,64,.5)},targetPlace,optsSneak),null);
  assert.ok(g.ready('place',{feet:v(.5,64,.5)},targetPlace,{...optsSneak,sneak:true}));
  // opts.sneak clamps standing eyeHeight down to <= 1.27 while keeping even lower eyeHeight
  assert.ok(g.ready('place',{feet:v(.5,64,.5),eyeHeight:1.62},targetPlace,{...optsSneak,sneak:true}));
  assert.equal(g.ready('place',{feet:v(.5,64,.5),eyeHeight:2.0},targetPlace,{...optsSneak,sneak:false}),null);

  // 5. PlacementVerifier uncertainPlacements reconciles late serverBlock + serverInventory within same epoch
  t.mock.timers.enable({apis:['setTimeout']});
  const pvBody=new EventEmitter();
  let invCount=3, dirtCount=2, invSeq=0;
  Object.assign(pvBody,{
    epoch:1,
    authoritativeCount:n=>n==='oak_planks'?invCount:n==='dirt'?dirtCount:0,
    authoritativeInventorySeq:()=>invSeq,
  });
  const verifier=new PlacementVerifier(pvBody,{timeoutMs:20,maxUncertainPlacements:4});
  const placePos={x:4,y:64,z:0};
  const pending=verifier.place({epoch:1,pos:placePos,expectedState:'oak_planks',before:3,startSeq:0},()=>{});
  const rej=assert.rejects(pending,{code:'UNCONFIRMED_EFFECT'});
  t.mock.timers.tick(20); await rej;
  assert.equal(verifier.uncertainCells.has('4,64,0'),true);
  assert.equal(verifier.uncertainPlacements.size,1);

  // Late block alone with before!==undefined does not clear until inventory debit arrives
  pvBody.emit('serverBlock',{epoch:1,pos:placePos,state:'oak_planks'});
  assert.equal(verifier.uncertainCells.has('4,64,0'),true);
  // Rollback resets serverConfirmed; unrelated inventory cannot reconcile a rolled-back placement
  pvBody.emit('serverBlock',{epoch:1,pos:placePos,state:'air'});
  invCount=2; invSeq=1;
  pvBody.emit('serverInventory',{epoch:1,seq:1});
  assert.equal(verifier.uncertainCells.has('4,64,0'),true);
  // Matching block + debited inventory reconciles and removes listeners
  pvBody.emit('serverBlock',{epoch:1,pos:placePos,state:'oak_planks'});
  assert.equal(verifier.uncertainCells.has('4,64,0'),false);
  assert.equal(verifier.uncertainPlacements.size,0);
  assert.equal(pvBody.listenerCount('serverBlock'),0);
  assert.equal(pvBody.listenerCount('serverInventory'),0);

  // Eviction of diagnostic details leaves both write fences and their proofs intact.
  const evictedVerifier=new PlacementVerifier(pvBody,{timeoutMs:20,maxUncertainPlacements:1});
  const p1={x:5,y:64,z:0}, p2={x:6,y:64,z:0};
  const r1=assert.rejects(evictedVerifier.place({epoch:1,pos:p1,expectedState:'oak_planks',before:2,startSeq:1},()=>{}),{code:'UNCONFIRMED_EFFECT'});
  t.mock.timers.tick(20); await r1;
  assert.equal(evictedVerifier.uncertainCells.has('5,64,0'),true);
  assert.equal(pvBody.listenerCount('serverBlock'),1);
  const r2=assert.rejects(evictedVerifier.place({epoch:1,pos:p2,expectedState:'dirt',before:2,startSeq:1},()=>{}),{code:'UNCONFIRMED_EFFECT'});
  t.mock.timers.tick(20); await r2;
  assert.equal(evictedVerifier.uncertainCells.has('5,64,0'),true);
  assert.equal(evictedVerifier.uncertainCells.has('6,64,0'),true);
  assert.equal(evictedVerifier.uncertainPlacements.size,1);
  assert.equal(pvBody.listenerCount('serverBlock'),1);
  assert.equal(pvBody.listenerCount('serverInventory'),1);
  pvBody.emit('serverBlock',{epoch:1,pos:p2,state:'dirt'});
  dirtCount=1; invSeq=2;
  pvBody.emit('serverInventory',{epoch:1,seq:2});
  assert.deepEqual([...evictedVerifier.uncertainCells],['5,64,0']);
  pvBody.emit('serverBlock',{epoch:1,pos:p1,state:'oak_planks'});
  invCount=1; invSeq=3;
  pvBody.emit('serverInventory',{epoch:1,seq:3});
  assert.equal(evictedVerifier.uncertainCells.size,0);
  assert.equal(pvBody.listenerCount('serverBlock'),0);
  assert.equal(pvBody.listenerCount('serverInventory'),0);
});

test('work_local refines 16 targets once, within two extra walking blocks, and probe sends no controls',async()=>{
  const w=new World({length:110,width:2,ceiling:66});
  const target=v(9,64,1); w.put(target,'oak_log');
  const targets=[{id:'near',ref:target}];
  for (let i=0;i<15;i++) {
    const ref=v(47+i*4,64,1);w.put(ref,'oak_log');targets.push({id:'far'+i,ref});
  }
  const goal=new GoalSet({kind:'face',targets,route:'safe',selection:'work_local',constraints:{mode:'dig'}});
  const r=await w.engine.probe(goal,{},w.ctx);
  assert.equal(r.diagnosis.code,'route_available',JSON.stringify(r));
  assert.equal(r.reached,false);assert.deepEqual(r.coveredIds,['near']);
  assert.equal(r.selected.id,'near');assert.equal(r.diagnosis.exactCoverage,false);
  assert.equal(r.timing.searches,1);assert.ok(r.timing.refinementCpuMs<=84,JSON.stringify(r.timing));
  assert.ok(r.timing.expanded<45,JSON.stringify(r.timing));
  assert.deepEqual(w.inputs,[]);assert.deepEqual(w.writes,[]);assert.deepEqual(w.bot.entity.position,v(.5,64,.5));
  reached(await w.engine.run(goal,{},w.ctx));
  const direct=await w.engine.probe(goal,{},w.ctx);
  assert.equal(direct.reached,true);assert.equal(direct.timing.searches,0);
});

test('hard stone is denied before planning or if the tool gate changes immediately before send',async()=>{
  const blocked=new World({length:4,ceiling:66});blocked.put(v(1),'stone');
  blocked.host.miningCost=()=>Infinity;
  assert.equal((await blocked.go(v(3),wild)).reason,'needs_tool');
  assert.deepEqual(blocked.writes,[]);
  blocked.host.miningCost=()=>7500; // The legacy driver prices even a bare hand.
  assert.equal((await blocked.go(v(3),wild)).reason,'needs_tool');assert.deepEqual(blocked.writes,[]);
  blocked.stock={wooden_pickaxe:1};
  let equipped=true;
  blocked.host.miningCost=()=>equipped?300:Infinity;
  blocked.host.prepareDig=()=>{equipped=false;};
  const stopped=await blocked.go(v(3),wild);
  assert.equal(stopped.reason,'needs_tool');assert.equal(stopped.pendingWrite,null);assert.deepEqual(blocked.writes,[]);
});

test('V4 | native cut uses the planned durable tool without changing the ordinary tool chooser',async()=>{
  const w=new World({length:4,ceiling:66}), target=v(1);w.put(target,'stone');
  const inventory=[['diamond_pickaxe',36,1],['iron_pickaxe',37,20]].map(([name,slot,reserve])=>{
    const def=data.itemsByName[name];
    return {name,slot,type:def.id,itemId:def.id,maxDurability:def.maxDurability,durabilityUsed:def.maxDurability-reserve};
  });
  const select=block=>chooseMiningTool({block,items:inventory,held:inventory[0],requireHarvestTool:true}).item;
  let heldSlot=36;
  w.host.toolSnapshot=()=>({heldSlot,usableTools:inventory,inventorySeq:w.seq,scope:{epoch:1,dimension:'overworld'}});
  w.host.cut=async (block,pos,authorize,ctx)=>{
    const tool=select(block);
    assert.equal(tool,inventory[1]);heldSlot=tool.slot;
    await w.verifier.verifyDig({epoch:ctx.epoch,pos,prevStateId:block.stateId,beforeSend:()=>authorize(pos)},()=>w.dig(block));
  };
  const block=w.raw(target);
  assert.equal(select(block),inventory[0]);
  reached(await w.go(v(3),wild));assert.deepEqual(w.writes,[['dig','1,64,0']]);
  assert.equal(select(block),inventory[0]);
});

test('PillarExit can increase the old heuristic but does not place without an outlet',async()=>{
  const pit=new World({length:4,material:2});
  for (const y of [64,65]) pit.put(v(1,y),'bedrock');
  const target=v(3), goal=Goals.stand(target);
  assert.ok(goal.heuristic(v(0,65))>goal.heuristic(v(0)));
  reached(await pit.go(target,wild));
  assert.deepEqual(pit.writes,[['place','0,64,0']]);
  const shaft=new World({length:1,material:4});
  const r=await shaft.go(v(3),wild);
  assert.equal(r.reached,false);assert.deepEqual(shaft.writes,[]);
});

test('PillarExit rechecks a disappearing outlet after takeoff and before dispatch',async()=>{
  const w=new World({length:4,material:2});
  for (const y of [64,65]) w.put(v(1,y),'bedrock');
  w.onTick=()=>{
    if (w.ms!==50) return;
    for (const y of [66,67]) { const p=v(1,y);w.put(p,'bedrock');w.receipt(p); }
  };
  const r=await w.go(v(3),wild);
  assert.equal(r.reached,false);assert.deepEqual(w.writes,[]);assert.equal(r.pendingWrite,null);
});

test('ClearAndAscend removes a reachable launch roof but not a suspended hazard',async()=>{
  const tunnel=()=>{
    const w=new World({length:3,ceiling:71});
    w.put(v(0,66),'dripstone_block');w.put(v(1,64),'bedrock');w.stock={wooden_pickaxe:1};
    return w;
  };
  const good=tunnel(), target=v(1,65);
  assert.ok(good.edges(v(0),wild).some(e=>e.primitive==='ClearAndAscend' && key(e.toBreak[0])==='0,66,0'));
  reached(await good.go(target,wild));
  assert.deepEqual(good.writes,[['dig','0,66,0']]);
  for (const upper of ['pointed_dripstone','gravel','water',null]) {
    const bad=tunnel();bad.put(v(0,67),upper);
    assert.equal((await bad.go(target,wild)).reached,false);
    assert.deepEqual(bad.writes,[]);
  }
});

test('ClearAndDescend opens a supported single step without removing its landing floor',async()=>{
  const w=new World({length:3,ceiling:66});w.put(v(1,63),'stone');w.stock={wooden_pickaxe:1};
  const target=v(1,63), edges=w.edges(v(0),wild,Goals.stand(target));
  assert.deepEqual(edges.find(e=>e.primitive==='ClearAndDescend')?.toBreak.map(key),['1,63,0']);
  reached(await w.go(target,wild));
  assert.equal(w.raw(v(1,62)).name,'bedrock');assert.deepEqual(w.writes,[['dig','1,63,0']]);
});

test('state descriptors are immutable and the column graph keeps surface heights and media separate',()=>{
  const w=new World();
  for (const name of ['dripstone_block','snow_block','podzol','moss_block'])
    assert.equal(w.terrain.describe(name).isSolidFloor,true,name);
  assert.equal(w.terrain.describe('powder_snow').isHazard,true);
  assert.equal(w.terrain.describe('packed_ice').isIce,true);
  const tip=w.terrain.describe({name:'pointed_dripstone',properties:{vertical_direction:'up',thickness:'tip'}});
  assert.ok(tip.isPointedDripstone);assert.equal(tip.isSolidFloor,false);
  w.put(v(1,69),'stone');w.put(v(1,66),'water');w.put(v(2,69),'stone');
  const a=w.terrain.at(v(1,69)),b=w.terrain.at(v(2,69));
  assert.equal(a,b);assert.ok(Object.isFrozen(a.properties) && Object.isFrozen(a.shapes[0]));
  const g=new StanceGraph(w.terrain.cached());
  assert.deepEqual(g.column(1,0,64,71).map(n=>[n.y,n.medium]),[[70,'ground'],[66,'water'],[64,'ground']]);
});

test('direct pickup and combat step use zero searches; a wilderness detour needs no edit',async()=>{
  const w=new World({width:3});
  const pickup=new GoalSet({kind:'pickup',targets:[{id:7,ref:v(2.7,64,.5),geometry:{radius:.55}}]});
  const r=await w.engine.run(pickup,safe,w.ctx);reached(r);
  assert.equal(r.timing.searches,0);assert.deepEqual(r.coveredIds,[7]);
  const aim={position:v(4.3,64,.5),width:.6,height:1.8};
  const fight=await w.engine.run(Goals.entityBand(()=>aim,w.terrain,{min:1,max:1.4}),safe,w.ctx);
  reached(fight);assert.equal(fight.timing.searches,0);
  const around=new World({width:3});around.put(v(1),'oak_leaves');around.put(v(1,65),'oak_leaves');
  reached(await around.go(v(4),wild));assert.deepEqual(around.writes,[]);
});

test('diagonal needs both shoulders and continuous foot support',async()=>{
  const open=new World({length:5,width:5,start:v(1.5,64,1.5)});
  assert.ok(open.edges(v(1,64,1)).some(e=>e.primitive==='diagonal' && e.x===2 && e.z===2));
  open.put(v(2,65,1),'bedrock'); // Shoulder hit even though the destination is empty.
  assert.ok(!open.edges(v(1,64,1)).some(e=>e.primitive==='diagonal' && e.x===2 && e.z===2));
  open.put(v(2,65,1),'air');open.put(v(2,63,1),'air');
  assert.ok(!open.edges(v(1,64,1)).some(e=>e.primitive==='diagonal' && e.x===2 && e.z===2));
  reached(await open.go(v(3,64,3)));
});

test('a safe 45-degree turn keeps forward input and momentum',async()=>{
  const w=new World({length:12,width:6,start:v(1.5,64,1.5)});
  const ex=new Executor(w.host,routeSpec(safe),w.ctx,{broken:0,placed:0,opened:0});
  const lookAt=w.bot.lookAt;
  let turn;
  w.bot.lookAt=point=>{
    if (!turn && point.z>1.5) {
      const {x,z}=w.bot.entity.velocity;
      turn={speed:Math.hypot(x,z),forward:w.controls.forward};
    }
    lookAt(point);
  };
  // The straight lead-in fills one six-block segment, so the diagonal is
  // actually taken as a turn instead of disappearing into the initial shortcut.
  const edges=[...Array.from({length:6},(_,i)=>v(i+2,64,1)),v(8,64,2),v(9,64,3),v(10,64,4)];
  const result=await ex.motion.followGround(edges,ex.stance());
  assert.deepEqual(result,{reached:true});
  assert.ok(turn?.forward && turn.speed>=.045,JSON.stringify(turn));
});

test('continuous dry sprint keeps at least 90% of the installed-physics no-obstacle baseline',async t=>{
  const flat=()=>{const w=new World({length:43,width:3,start:v(2.5,64,1.5)});w.bot.food=20;return w;};
  const base=flat();
  base.bot.lookAt(v(36,65.62,1.5));
  base.bot.setControlState('sprint',true);base.bot.setControlState('forward',true);
  while (base.bot.entity.position.x<32.5) await base.sleep(50);
  const run=flat();
  reached(await run.go(v(36,64,1),{...safe,allowSprintJump:false}));
  const crossing=run.poses.findIndex(p=>p.x>=32.5);
  assert.ok(crossing>=0 && (crossing+1)*50<=base.ms/.9,JSON.stringify({crossing,baselineMs:base.ms}));
  t.diagnostic(`30 blocks: baseline ${base.ms}ms; navigator ${(crossing+1)*50}ms`);
  assert.ok(run.inputs.some(([,k,on])=>k==='sprint'&&on));
  const jump=flat();
  reached(await jump.go(v(36,64,1)));
  assert.ok(jump.inputs.some(([,k,on])=>k==='jump'&&on));
  assert.ok(jump.poses.some(p=>p.y>64.5));
  const low=flat();low.bot.food=6;
  reached(await low.go(v(12,64,1)));
  assert.ok(!low.inputs.some(([,k,on])=>k==='sprint'&&on || k==='jump'&&on));
});

test('low ceilings forbid sprint jumps and ice is traversed without sprint or mining',async()=>{
  const tunnel=new World({length:16,ceiling:66});tunnel.bot.food=20;
  reached(await tunnel.go(v(12)));
  assert.ok(tunnel.inputs.some(([,k,on])=>k==='sprint'&&on));
  assert.ok(!tunnel.inputs.some(([,k,on])=>k==='jump'&&on));

  const ice=new World({length:6});ice.bot.food=20;
  for(let x=1;x<=4;x++) ice.put(v(x,63),'ice');
  reached(await ice.go(v(5),wild));
  assert.ok(!ice.inputs.some(([,k,on])=>k==='sprint'&&on));
  assert.deepEqual(ice.writes,[]);
});

test('SprintJump forecasting does not modify the live Mineflayer movement-speed attribute',()=>{
  const w=new World({length:12});
  const moduleKey=w.physics.movementSpeedAttribute;
  const speed=Object.freeze({value:.1,modifiers:Object.freeze([])});
  w.bot.entity.attributes=Object.freeze({[moduleKey]:speed});
  const ex=new Executor(w.host,routeSpec(safe),w.ctx,{broken:0,placed:0,opened:0});
  assert.ok(ex.motion.sprintJump(v(8.5,64,.5),64,{width:.6,height:1.8}));
  assert.equal(w.bot.entity.attributes[moduleKey],speed);
  assert.deepEqual(w.bot.entity.position,v(.5,64,.5));
  assert.deepEqual(w.inputs,[]);
});

test('direct target removal and a changed stop generation fence controls and listeners',async()=>{
  const w=new World();let drop={position:v(2.75,64,.5)};
  const goal={kind:'pickup',targets:[{id:'drop',ref:()=>drop,geometry:{radius:.5}}]};
  w.onTick=()=>{drop=null;};
  const gone=await w.engine.run(goal,safe,w.ctx);
  assert.equal(gone.reason,'target_gone');assert.equal(gone.reached,false);assert.equal(gone.timing.searches,0);
  assert.equal(w.listenerCount('serverBlock'),0);assert.ok(!Object.values(w.controls).some(Boolean));
  const stop=new World();stop.stopGeneration=0;stop.onTick=()=>{stop.stopGeneration=1;};
  const r=await stop.engine.run(Goals.stand(v(4)),safe,{...stop.ctx,stopGeneration:0});
  assert.equal(r.reason,'interrupted');assert.equal(r.pendingWrite,null);
  assert.ok(!Object.values(stop.controls).some(Boolean));
});

test('review: the physics tick and abort paths both detach their listeners',async()=>{
  const w=new World(), controller=new AbortController(), {signal}=controller;
  const ex=new Executor({...w.host,sleep:undefined},routeSpec(safe),{signal,guard:()=>signal.throwIfAborted()},{});
  const wait=ex.tick();
  assert.equal(w.bot.listenerCount('physicsTick'),1);
  assert.equal(getEventListeners(signal,'abort').length,1);
  w.bot.emit('physicsTick');
  await wait;
  assert.equal(w.bot.listenerCount('physicsTick'),0);
  assert.equal(getEventListeners(signal,'abort').length,0);

  const interrupted=assert.rejects(ex.tick(),{name:'AbortError'});
  assert.equal(w.bot.listenerCount('physicsTick'),1);
  controller.abort();
  await interrupted;
  assert.equal(w.bot.listenerCount('physicsTick'),0);
  assert.equal(getEventListeners(signal,'abort').length,0);
});

test('review: pending doors stay latched on air or open:false and clear only on open:true in the same scope',()=>{
  const m=new TripMemory(), p=v(1), k=key(p);
  m.scope(2,'overworld');
  m.markDoor(p,'oak_door');
  for (const nonOpen of [
    {epoch:1,pos:p,state:'oak_door',properties:{open:true}},
    {epoch:2,pos:p,dimension:'nether',state:'oak_door',properties:{open:true}},
    {epoch:2,pos:v(2),state:'oak_door',properties:{open:true}},
    {epoch:2,pos:p,state:'air'},
    {epoch:2,pos:p,state:'oak_door',properties:{open:false},dimension:'overworld'},
    {epoch:2,pos:p},
  ]) {
    m.serverBlock(nonOpen);
    assert.equal(m.pendingDoors.has(k),true,JSON.stringify(nonOpen));
  }
  m.serverBlock({epoch:2,pos:p,state:'oak_door',properties:{open:true}});
  assert.equal(m.pendingDoors.has(k),false);

  m.markDoor(p,'spruce_door');
  m.serverBlock({epoch:2,pos:p,dimension:'overworld',properties:{open:true}});
  assert.equal(m.pendingDoors.has(k),false);
});

test('review: door dispatch rolls back pre-send failures but latches a sent timeout across verifier, pendingWrite and pendingDoors',async()=>{
  const w=new World({ceiling:67}), p=v(1,64,0), upper=v(1,65,0), memory=w.engine.memory;
  w.put(p,'oak_door',{facing:'east',half:'lower'});
  w.put(upper,'oak_door',{facing:'east',half:'upper'});
  memory.scope(1,'overworld');
  const notSent=Object.assign(new Error('lease revoked before dispatch'),{details:{dispatch:'notSent'}});
  let listening=false, guardBlocked=false;
  const subscribed=event=>{if(event==='serverBlock') listening=true;};
  const host={...w.host,memory,useDoor:()=>{throw notSent;}};
  const ex=new Executor(host,routeSpec(wild),{...w.ctx,dimension:'overworld',guard(){
    if (guardBlocked && listening) throw notSent;
  }},{opened:0});
  const noLatch=()=>{
    assert.equal(ex.pendingWrite,null);
    assert.equal(memory.pendingDoors.size,0);
    assert.equal(w.verifier.uncertainCells.size,0);
    assert.equal(w.host.body.listenerCount('serverBlock'),0);
  };

  w.on('newListener',subscribed);
  guardBlocked=true;
  host.useDoor=()=>assert.fail('guard must run before invoking transport');
  await assert.rejects(ex.open(p),err=>err===notSent);
  w.off('newListener',subscribed);
  noLatch();

  guardBlocked=false;
  host.useDoor=()=>{
    assert.equal(ex.pendingWrite.action,'use'); // The synchronous transport is armed.
    assert.ok(memory.pendingDoors.has(key(p)));
    assert.ok(memory.pendingDoors.has(key(upper)));
    throw notSent;
  };
  await assert.rejects(ex.open(p),err=>err===notSent);
  noLatch();

  host.useDoor=()=>w.writes.push(['use',key(p)]);
  await assert.rejects(ex.open(p),{reason:'unconfirmed_edit'});
  assert.deepEqual(w.writes,[['use',key(p)]]);
  assert.deepEqual(ex.pendingWrite,{action:'use',pos:xyz(p),epoch:1});
  assert.ok(memory.pendingDoors.has(key(p)));
  assert.ok(memory.pendingDoors.has(key(upper)));
  assert.ok(w.verifier.uncertainCells.has(key(p)));
  assert.ok(w.verifier.uncertainCells.has(key(upper)));
  assert.equal(w.host.body.listenerCount('serverBlock'),1);

  assert.throws(
    ()=>w.verifier.reserveExternalWrite({epoch:1,pos:p,keys:[key(p)]}),
    err=>err.code==='UNCONFIRMED_EFFECT' && err.details?.dispatch==='notSent' && err.details?.reason==='write_fence'
  );

  const lowerProps=w.raw(p).getProperties(), upperProps=w.raw(upper).getProperties();

  // Authoritative open:false does not release the fence.
  w.emit('serverBlock',{epoch:1,pos:p,state:'oak_door',properties:{...lowerProps,open:false}});
  assert.ok(w.verifier.uncertainCells.has(key(p)));
  assert.ok(ex.pendingWrite!==null);
  assert.ok(memory.pendingDoors.has(key(p)));
  assert.equal(w.host.body.listenerCount('serverBlock'),1);

  // Only receiving open:true for one half still keeps the fence latched.
  w.emit('serverBlock',{epoch:1,pos:p,state:'oak_door',properties:{...lowerProps,open:true}});
  assert.ok(w.verifier.uncertainCells.has(key(p)));
  assert.ok(ex.pendingWrite!==null);
  assert.ok(memory.pendingDoors.has(key(p)));
  assert.equal(w.host.body.listenerCount('serverBlock'),1);

  // Authoritative open:true across all parts releases verifier.uncertainCells, ex.pendingWrite, and memory.pendingDoors together.
  w.emit('serverBlock',{epoch:1,pos:upper,state:'oak_door',properties:{...upperProps,open:true}});
  noLatch();
});

test('review: drowning escape releases forward and jump on success, failure and throw',async()=>{
  for (const mode of ['success','frozen','throw']) {
    const w=new World({length:6,start:v(1.5,62,.5)});
    for(let x=1;x<=4;x++) for(let y=60;y<=64;y++) w.put(v(x,y),'water');
    for(let x=1;x<=3;x++) w.put(v(x,65),'ice');
    const ex=new Executor(w.host,routeSpec(safe),w.ctx,{});
    if (mode==='frozen') w.freeze=true;
    if (mode==='throw') {
      w.onTick=()=>{throw new Error('interrupted mid-ascent');};
      await assert.rejects(ex.motion.escape('drowning'),/interrupted mid-ascent/);
    } else assert.equal(await ex.motion.escape('drowning'),mode==='success');
    assert.ok(w.inputs.some(([,key,on])=>on && (key==='forward' || key==='jump')),mode);
    assert.equal(w.controls.forward,false,mode);
    assert.equal(w.controls.jump,false,mode);
  }
});

test('review: authoritative tool IDs count and a missing held slot cannot match',()=>{
  const tool={type:'pickaxe',itemId:data.itemsByName.iron_pickaxe.id,slot:null};
  const stone=new TerrainView({}).describe('stone');
  let heldSlot=null;
  const host={toolSnapshot:()=>({heldSlot,usableTools:[tool]})};
  assert.equal(toolAdmits(host,stone),true);
  assert.equal(toolAdmits(host,stone,{held:true}),false);
  heldSlot=36;
  assert.equal(toolAdmits(host,stone,{held:true}),false);
  tool.slot=36;
  assert.equal(toolAdmits(host,stone,{held:true}),true);
});

test('review: replanning keeps definite blockers and forgets stale reasons after progress',async t=>{
  const w=new World({length:5,ceiling:66});
  const changed=v(1);
  w.onTick=()=>{
    w.put(changed,'stone');w.receipt(changed);
    w.onTick=null;
  };
  const missing=await w.go(v(4),wild);
  assert.equal(missing.reason,'needs_tool');
  assert.equal(missing.diagnosis.code,'needs_tool');
  assert.equal(missing.retryOn,'inventory_change');
  assert.deepEqual(w.writes,[]);

  const blocked=new World({length:6,ceiling:66});
  for(const y of [64,65]) blocked.put(v(4,y),'bedrock');
  const followGround=Locomotion.prototype.followGround;
  let first=true;
  t.mock.method(Locomotion.prototype,'followGround',function(...args){
    if (first) {
      first=false;blocked.put(v(1),'grass');blocked.receipt(v(1));
      return {reason:'changed',index:0};
    }
    return followGround.apply(this,args);
  });
  const frontier=await blocked.go(v(5));
  assert.equal(Math.floor(frontier.pos.x),0);
  assert.equal(frontier.reason,'no_path');
  assert.equal(frontier.diagnosis.code,'no_path');
});

test('review: a fractional terminal waypoint crosses the cell boundary without stalling',async()=>{
  const w=new World({length:6,start:v(3.005,64,.5)}), ex=new Executor(w.host,routeSpec(safe),w.ctx,{});
  const edge={x:2,y:64,z:0,aim:v(2.99,64,.5),stopXz:.05};
  assert.deepEqual(await ex.motion.followGround([edge],ex.stance()),{reached:true});
  assert.deepEqual(w.inputs.find(([,key])=>key==='forward'),[0,'forward',true]);
  assert.equal(key(ex.stance()),'2,64,0');
  assert.ok(w.ms<1500);
});

test('review: navigation detaches all scoped listeners when clearing controls throws',async()=>{
  const w=new World();
  const botEvents=['forcedMove','chunkColumnLoad','chunkColumnUnload','entityMoved','entitySpawn','entityGone'];
  const existing=()=>{};
  w.bot.on('entityMoved',existing);
  let attempted=false;
  w.bot.clearControlStates=()=>{
    attempted=true;
    throw new Error('disconnected during cleanup');
  };
  reached(await w.go(v(0))); // Already at the goal: only final cleanup runs.
  assert.ok(attempted);
  assert.equal(w.listenerCount('serverBlock'),0);
  for (const e of botEvents) assert.deepEqual(w.bot.listeners(e),e==='entityMoved'?[existing]:[],e);
});

test('review: diagonal recovery recenters instead of attempting a diagonal side-step',async()=>{
  const w=new World({length:6,width:6,start:v(2.5,64,2.5)}), ex=new Executor(w.host,routeSpec(safe),w.ctx,{});
  assert.ok(await ex.recover(ex.stance(),v(3,64,3)));
  assert.ok(!w.inputs.some(([,key,on])=>on && key==='forward'));
});

test('review: ladder travel rejects a removed ladder and watches stalled descents',async()=>{
  const ladder=y=>{
    const w=new World({start:v(1.5,y,.5)});
    for (const level of [64,65]) w.put(v(1,level),'ladder');
    return w;
  };
  const up=ladder(64), target=v(1,65);
  const ascent=new Executor(up.host,routeSpec(safe),up.ctx,{});
  up.onTick=()=>up.put(target,'air');
  assert.equal(await ascent.motion.travel({...target,motion:'climb'},ascent.stance()),false);
  assert.equal(up.ms,50);

  const down=ladder(65), descent=new Executor(down.host,routeSpec(safe),down.ctx,{});
  down.freeze=true;
  assert.equal(await descent.motion.travel({...v(1,64),motion:'climb'},descent.stance()),false);
  assert.equal(down.ms,400);
});

test('review: sprint forecasting requires a version and tolerates missing modifiers',()=>{
  const w=new World({length:12}), ex=new Executor(w.host,routeSpec(safe),w.ctx,{});
  const forecast=()=>ex.motion.sprintJump(v(8.5,64,.5),64,{width:.6,height:1.8});
  w.bot.version=undefined;
  assert.equal(forecast(),false);
  w.bot.version='1.20.1';
  const speed=Object.freeze({value:.1});
  const attr=w.physics.movementSpeedAttribute;
  w.bot.entity.attributes=Object.freeze({[attr]:speed});
  assert.equal(forecast(),true);
  assert.equal(w.bot.entity.attributes[attr],speed);
});

test('pickup boxes use axial gaps above and below the feet, without routing through walls',async()=>{
  const {pickupGap,withinPickupBox}=await import('../../dist/body/navigation/terrain.js');
  const feet=v(.5,64,.5), high=v(1.5,65,.5);
  assert.equal(withinPickupBox(feet,high),true);
  assert.equal(withinPickupBox(feet,v(.5,63.26,.5)),true);
  assert.equal(withinPickupBox(feet,v(.5,63.25,.5)),false);
  assert.equal(pickupGap(feet,high),0);
  assert.ok(Math.abs(pickupGap(feet,v(2.925,64,.5))-1)<1e-8);
  const w=new World({width:1});
  for(const goal of [Goals.pickup(high),new GoalSet({kind:'pickup',targets:[{id:1,ref:()=>high}]})]){
    const r=await w.engine.run(goal,safe,w.ctx);
    assert.ok(r.reached);assert.equal(w.poses.length,0);
  }
  w.put(v(1),'bedrock');w.put(v(1,65),'bedrock');w.put(v(1,66),'bedrock');
  const blocked=await w.engine.run(Goals.pickup(v(3.5,64,.5)),safe,w.ctx);
  assert.equal(blocked.reached,false);assert.deepEqual(w.writes,[]);
});

function motionTrace(w) {
  const ticks=[], clears=[];
  const sample=()=>({ms:w.ms,x:w.bot.entity.position.x,y:w.bot.entity.position.y,
    speed:Math.hypot(w.bot.entity.velocity.x,w.bot.entity.velocity.z),grounded:w.bot.entity.onGround,
    forward:w.controls.forward});
  const clear=w.bot.clearControlStates;
  w.bot.clearControlStates=()=>{clears.push(sample());clear();};
  w.onTick=()=>ticks.push(sample());
  return {ticks,clears};
}

test('24-block double ridge: one continuous control run beats flat legs plus discrete ledges',async t=>{
  const ridges=[7,16], make=()=>{
    const w=new World({length:27});w.bot.food=20;
    for (const x of ridges) w.put(v(x),'stone');
    return w;
  };
  const legacy=make(), baseline=motionTrace(legacy), ex=new Executor(legacy.host,routeSpec(safe),legacy.ctx,{});
  let leg=[];
  const flush=async()=>{
    if (leg.length) assert.deepEqual(await ex.motion.followGround(leg,ex.stance()),{reached:true});
    leg=[];
  };
  for (let x=1;x<=24;x++) {
    const from=v(x-1,ridges.includes(x-1)?65:64), edge=legacy.edges(from).find(e=>e.x===x);
    if (edge.y===from.y) leg.push(edge);
    else {await flush();await ex.step(edge,from);}
  }
  await flush(); assert.equal(ex.stance().x,24);
  const w=make(), {ticks,clears}=motionTrace(w), phases=[];
  w.ctx.recordPhase=(name,ms)=>phases.push([name,ms]);
  reached(await w.go(v(24)));
  assert.ok(baseline.clears.length>=10 && clears.length<=4);
  for (const x of ridges) assert.ok(ticks.some(p=>p.grounded && p.y===65 && Math.floor(p.x)===x));
  assert.ok(ticks.filter(p=>p.x>2 && p.x<23).every(p=>p.forward && p.speed>=.045));
  for (let n=60;n<ticks.length;n++) assert.ok(ticks[n].x-ticks[n-60].x>1,'three seconds without progress');
  assert.deepEqual(phases,[]);assert.ok(w.ms<legacy.ms);
  t.diagnostic(`24 blocks, two ridges: split ${legacy.ms}ms / ${baseline.clears.length} clears; continuous ${w.ms}ms / ${clears.length} clears`);
});

test('prefix takes a dry suffix before braking, across two committed mixed-elevation anchors',async t=>{
  const w=new World({length:27});w.bot.food=20;
  for (const x of [2,9,18]) w.put(v(x),'stone');
  const {ticks,clears}=motionTrace(w), plans=[], raw=w.raw.bind(w);
  const tick=w.onTick, gates=[Promise.withResolvers(),Promise.withResolvers()];
  w.onTick=()=>{
    tick();
    if (w.bot.entity.position.x>3.5) gates[0].resolve();
    if (w.bot.entity.position.x>10.5) gates[1].resolve();
  };
  let cpu=0, nextSlice=8;
  t.mock.method(performance,'now',()=>cpu);
  // Leave a checked continuation beyond each braking point.
  w.raw=p=>{if (p.x===nextSlice) {cpu+=4;nextSlice=nextSlice===8?15:Infinity;}return raw(p);};
  const original=TripPlanner.prototype.plan;
  t.mock.method(TripPlanner.prototype,'plan',async function(start,...args){
    const plan=await original.call(this,start,...args);
    if (start.x) await gates[start.x<10?0:1].promise;
    plans.push({start,plan,readyX:w.bot.entity.position.x});
    return plan;
  });
  const r=await w.go(v(24),{firstSegmentMs:2,allowSprintJump:false});reached(r);
  assert.deepEqual(plans.map(p=>p.plan.kind),['prefix','prefix','goal']);
  for (const [i,{plan}] of plans.slice(0,2).entries()) {
    assert.ok(plan.path.some(e=>e.motion==='jump') && plan.path.some(e=>e.motion==='drop'));
    const tail=plan.path.at(-1);
    assert.equal(key(plans[i+1].start),key(tail));
    assert.ok(plans[i+1].readyX>plans[i].start.x+2 && plans[i+1].readyX<tail.x-1,
      JSON.stringify({readyX:plans[i+1].readyX,start:plans[i].start.x,tail:tail.x}));
    const crossing=ticks.filter(p=>Math.abs(p.x-tail.x-.5)<.65);
    assert.ok(crossing.length && crossing.every(p=>p.forward && p.speed>=.045));
  }
  assert.ok(clears.length && clears.every(p=>p.x>24 && p.speed<.045));
});

test('a late safe suffix brakes at the prefix; a proven wilderness route brakes before editing',async t=>{
  for (const late of [true,false]) {
    const w=new World({length:17});w.bot.food=20;w.put(v(2),'stone');
    if (!late) {
      for (let y=64;y<w.ceiling;y++) w.put(v(12,y),'oak_leaves');
    }
    const {clears}=motionTrace(w), release=Promise.withResolvers();
    let cpu=0, sliced=false, suffix, plans=[], readyAt, atEdit;
    const raw=w.raw.bind(w);
    w.raw=p=>{if (!sliced && p.x===7) {sliced=true;cpu+=4;}return raw(p);};
    const clock=t.mock.method(performance,'now',()=>cpu);
    const original=TripPlanner.prototype.plan;
    const spy=t.mock.method(TripPlanner.prototype,'plan',async function(start,...args){
      const plan=await original.call(this,start,...args);
      plans.push({ start, plan });
      if (!suffix && (late?start.x>0:start.x===0)) {
        suffix=plan;if (late) await release.promise;
        readyAt=w.bot.entity.position.x;
      }
      return plan;
    });
    const clear=w.bot.clearControlStates;
    w.bot.clearControlStates=()=>{clear();if (late) release.resolve();};
    const tick=w.host.sleep;
    w.host.sleep=async ms=>{await tick(ms);await new Promise(resolve=>setImmediate(resolve));};
    const dig=w.dig.bind(w);
    w.dig=b=>{
      atEdit??={pos:w.bot.entity.position,speed:Math.hypot(w.bot.entity.velocity.x,w.bot.entity.velocity.z),
        moving:Object.values(w.controls).some(Boolean)};
      dig(b);
    };
    const r=await w.go(v(15),{...(late?safe:wild),firstSegmentMs:2,allowSprintJump:false});
    reached(r);
    if (late) {
      const prefixTail=plans.find(p=>p.plan.kind==='prefix')?.plan.path.at(-1);
      assert.equal(suffix.kind,'goal');
      assert.ok(prefixTail && prefixTail.x<10 && clears.some(p=>Math.floor(p.x)===prefixTail.x && p.grounded && p.speed<.045));
    } else {
      assert.ok(r.timing.prefixes>=1);
      const goalPlan=plans.find(p=>p.plan.kind==='goal')?.plan;
      assert.ok(goalPlan);
      assert.deepEqual(goalPlan.path.flatMap(e=>e.toBreak).map(key),['12,65,0','12,64,0']);
      assert.equal(readyAt,.5);
      assert.equal(Math.floor(atEdit.pos.x),11);assert.ok(atEdit.speed<.045 && !atEdit.moving);
    }
    spy.mock.restore();clock.mock.restore();
  }
});

test('active corridor ignores a storm of distant packets but fences a forward obstruction on the next tick',async t=>{
  const w=new World({length:40,start:v(16.5,64,.5)}), ex=new Executor(w.host,routeSpec(safe),w.ctx,{});
  const build=t.mock.method(ex.motion,'groundSegment'), changed=t.mock.method(ex,'corridorChanged');
  w.on('serverBlock',p=>ex.invalidate(p.pos));
  w.onTick=()=>{
    if (w.ms===200) {w.put(v(21,65),'stone');w.receipt(v(21,65));}
    for (let i=0;i<140;i++) w.receipt(i%2?v(2):v(18,64,12));
  };
  const edges=Array.from({length:12},(_,i)=>v(17+i));
  assert.deepEqual(await ex.motion.followGround(edges,ex.stance()),{reason:'changed',index:0});
  assert.equal(w.ms,200);assert.equal(build.mock.callCount(),1);
  assert.deepEqual(changed.mock.calls.map(c=>c.result),[false,false,false,true]);
  assert.ok(!Object.values(w.controls).some(Boolean));
  const bounds=[16,63,0,21,66,0], hits=(p,column)=>{const seq=ex.changeSeq;ex.invalidate(p,column);return ex.corridorChanged(seq,bounds);};
  assert.equal(hits(v(17,63)),true);assert.equal(hits(v(17,66)),true);
  assert.equal(hits(v(17,67)),false);assert.equal(hits(v(32),true),false);
  assert.equal(hits(v(16),true),true);assert.equal(hits(null),true);
});

test('a suffix invalidated before attachment cannot carry momentum past the prefix',async t=>{
  const w=new World({length:17,ceiling:68});w.bot.food=20;
  let cpu=0, sliced=false, stale=false;
  const raw=w.raw.bind(w), {clears}=motionTrace(w);
  w.raw=p=>{if (!sliced && p.x===7) {sliced=true;cpu+=4;}return raw(p);};
  t.mock.method(performance,'now',()=>cpu);
  const original=TripPlanner.prototype.plan;
  let prefixTail;
  t.mock.method(TripPlanner.prototype,'plan',async function(start,...args){
    const plan=await original.call(this,start,...args);
    if (plan.kind==='prefix' && !prefixTail) prefixTail=plan.path.at(-1);
    if (!stale && start.x>0) {
      assert.equal(plan.kind,'goal');
      for (let y=64;y<w.ceiling;y++) {w.put(v(12,y),'bedrock');w.receipt(v(12,y));}
      stale=true;
    }
    return plan;
  });
  const r=await w.go(v(15),{firstSegmentMs:2,allowSprintJump:false});
  assert.ok(stale);assert.equal(r.reason,'no_path');
  assert.equal(Math.floor(r.pos.x),prefixTail.x);
  assert.ok(clears.some(p=>Math.floor(p.x)===prefixTail.x && p.speed<.045));
});

test('a right angle on a one-block crest brakes on that stance before taking the drop',async()=>{
  const w=new World({length:10,width:8,start:v(1.5,64,1.5)});w.bot.food=20;w.put(v(6,64,1),'stone');
  const ex=new Executor(w.host,routeSpec(safe),w.ctx,{}), look=w.bot.lookAt;
  let turn;
  w.bot.lookAt=p=>{
    if (p.z>1.5 && !turn) turn={stance:ex.stance(),speed:Math.hypot(w.bot.entity.velocity.x,w.bot.entity.velocity.z)};
    look(p);
  };
  const path=[v(2,64,1),v(3,64,1),v(4,64,1),v(5,64,1),v(6,65,1),v(6,64,2),v(6,64,3),v(6,64,4)];
  assert.deepEqual(await ex.motion.followGround(path,ex.stance()),{reached:true});
  assert.equal(key(turn.stance),'6,65,1');assert.ok(turn.speed<.045);
});

test('consecutive jumps and slab steps keep momentum onto the plateau and down the staircase',async()=>{
  for (const heights of [[0,0,1,2,3,3,3,2,1,0],[0,0,.5,1,1.5,2,2,2,1,0]]) {
    const w=new World({length:18,ceiling:74});w.bot.food=20;
    for (const [i,h] of heights.entries()) {
      for (let y=0;y<Math.floor(h);y++) w.put(v(i+1,64+y),'stone');
      if (h%1) w.put(v(i+1,64+Math.floor(h)),'stone_slab',{type:'bottom'});
    }
    const {ticks,clears}=motionTrace(w), ex=new Executor(w.host,routeSpec(safe),w.ctx,{});
    const path=[...heights,0,0,0].map((h,i)=>v(i+1,64+h));
    assert.deepEqual(await ex.motion.followGround(path,ex.stance()),{reached:true});
    assert.equal(clears.length,1);
    assert.ok(ticks.some(p=>p.grounded && p.y===64+Math.max(...heights)));
    assert.ok(ticks.filter(p=>p.x>2 && p.x<10).every(p=>p.speed>=.045));
  }
});

test('dry drops land on the verified level at depths 1–3, and reject changed or unsafe landings',async()=>{
  for (const depth of [1,2,3]) {
    const w=new World({length:19});w.bot.food=20;
    for (let x=8;x<19;x++) for (let y=64-depth;y<64;y++) w.put(v(x,y),'air');
    const {ticks,clears}=motionTrace(w), ex=new Executor(w.host,routeSpec(safe),w.ctx,{});
    const path=Array.from({length:16},(_,i)=>v(i+1,i<7?64:64-depth)); // Bare XYZ, no motion hints.
    assert.deepEqual(await ex.motion.followGround(path,ex.stance()),{reached:true});
    assert.ok(ticks.some(p=>p.x>=8 && p.grounded && p.y===64-depth));
    assert.ok(ticks.filter(p=>p.x>6 && p.x<13).every(p=>p.forward && p.speed>=.045));
    assert.equal(clears.length,1);
  }
  for (const hazard of ['ice','water','magma_block',null,'too_deep']) {
    const w=new World();w.put(v(1,63),'air');
    if (hazard!=='too_deep') w.put(v(1,62),hazard);
    const ex=new Executor(w.host,routeSpec({maxDropDown:hazard==='too_deep'?0:3}),w.ctx,{});
    assert.equal((await ex.motion.followGround([v(1,63)],ex.stance())).reason,'changed');
    assert.deepEqual(w.inputs,[]);
  }
});

test('mid-jump abort and forcedMove synchronously release controls and cancel a queued jump',async()=>{
  for (const mode of ['abort','forcedMove']) {
    const w=new World({length:8}), controller=new AbortController();
    w.put(v(1),'stone');w.ctx.signal=controller.signal;
    let interrupted=false;
    w.onTick=()=>{
      if (interrupted || w.bot.entity.position.y<64.3) return;
      assert.equal(w.controls.forward,true);w.bot.jumpQueued=true;
      if (mode==='abort') controller.abort();
      else {
        // The authoritative position packet takes the player back to takeoff.
        w.inPhysics=true;
        w.bot.entity.position=v(.5,64,.5);w.bot.entity.velocity=v(0,0,0);w.bot.entity.onGround=true;
        w.inPhysics=false;
        w.bot.emit('forcedMove');
      }
      assert.equal(w.bot.jumpQueued,false);assert.ok(!Object.values(w.controls).some(Boolean));
      interrupted=true;
    };
    const r=await w.go(v(6));
    assert.ok(interrupted);assert.ok(!Object.values(w.controls).some(Boolean));
    if (mode==='abort') assert.equal(r.reason,'interrupted');else reached(r);
    assert.equal(getEventListeners(controller.signal,'abort').length,0);
  }
});

test('body_timeline: actual control or aim marks the lease once; idle and vertical progress do not stall',async t=>{
  const {DaemonCore}=await import('../../dist/daemon/index.js');
  const {createMineflayerDriver}=await import('../../dist/body/index.js');
  const {FakeBodyAdapter}=await import('../../dist/body/testing/fake-body-adapter.js');
  const w=new World(), body=new FakeBodyAdapter(), driver=createMineflayerDriver({});
  let rpc,task,now=100,drive;
  const runner={start(_code,dispatch){rpc=dispatch;task=Promise.withResolvers();return {done:task.promise,stop:()=>task.resolve({state:'stopped'})};}};
  const core=new DaemonCore({body,runner});t.after(()=>core.close());
  t.mock.method(performance,'now',()=>now);
  await core.call('connect',{profile:'local'});
  body.execute=async(_cap,_args,ctx)=>{
    const ex=new Executor(w.host,routeSpec(safe),{...w.ctx,...driver._navigationTimingCtx(ctx)},{});
    await drive(ex);
    return {effects:'confirmed'};
  };
  const stats=()=>core.metricsSnapshot().smoothness.body_timeline;
  for (const [i,first] of ['aim','control'].entries()) {
    const job=core.startJob('navigate');
    drive=ex=>ex.control('forward',false);
    await rpc('mc.move',{to:{x:1,y:64,z:0}});assert.equal(stats().lease_to_first_input_ms.calls,i);
    now+=23;
    drive=async ex=>{
      if (first==='aim') await ex.aim(v(1));else ex.control('forward',true);
      assert.equal(stats().lease_to_first_input_ms.calls,i+1);
      now+=120;ex.control('jump',true);await ex.aim(v(2));
      ex.clear();
    };
    await rpc('mc.move',{to:{x:1,y:64,z:0}});
    drive=async ex=>{
      const p=v(0), aim=v(10,68);
      for (let j=0;j<5;j++) {w.ms+=500;assert.equal(ex.watch.sample(p,false,aim),false);}
      for (let j=0;j<5;j++) {w.ms+=500;assert.equal(ex.watch.sample(v(0,64+j*.2),true,aim),false);}
      assert.equal(stats().stall_with_move_intent_ms.calls,i);
      ex.watch.pause();w.freeze=true;
      const at=w.ms;
      assert.equal((await ex.motion.followGround([v(2)],ex.stance())).reason,'stuck');
      assert.equal(w.ms-at,400);
    };
    await rpc('mc.move',{to:{x:1,y:64,z:0}});
    task.resolve({state:'ok',effects:'confirmed'});await job.done;
    assert.equal(stats().lease_to_first_input_ms.calls,i+1);assert.equal(stats().lease_to_first_input_ms.avg_ms,23);
    assert.equal(stats().stall_with_move_intent_ms.calls,i+1);assert.equal(stats().stall_with_move_intent_ms.avg_ms,400);
  }
});

// Give every crossing an approach from rest, an actual far-bank stance and at
// least four metres of dry runout. The bottom is two blocks below the bank.
function parkourWorld({gap=1,dy=0,diagonal=false,creek=false,hurdle=false,depth=2,narrow=false,start}={}) {
  const bank=v(7,64,narrow?0:6), dz=Number(diagonal);
  const farBank=v(bank.x+gap+1,64+dy,bank.z+dz*(gap+1));
  // A fast vault lands a cell beyond the obstacle's far face. Leave the
  // first far-bank cell clear: this is a single full-height hurdle, not two.
  const land=hurdle?farBank.offset(1,0,0):farBank;
  const w=new World({length:20,width:narrow?1:18,start:start??v(bank.x-3+.5,64,bank.z-3*dz+.5)});
  w.bot.food=20;
  for (let x=0;x<w.length;x++) for (let z=0;z<w.width;z++) {
    const near=diagonal && gap ? x+z<=bank.x+bank.z : x<=bank.x;
    const far=diagonal ? gap ? x+z>=farBank.x+farBank.z : x>=farBank.x && z>=farBank.z : x>=farBank.x;
    if (far) {
      for (let y=Math.min(64,land.y);y<Math.max(64,land.y);y++) w.put(v(x,y,z),dy>0?'stone':'air');
    } else if (!near && gap) {
      if (hurdle) w.put(v(x,64,z),'oak_log');
      else for (let y=64-depth;y<64;y++) w.put(v(x,y,z),creek?'water':'air');
    }
  }
  return {w,bank,land,dz};
}
function crossingEdges({w,bank,land,dz},spec={}) {
  const found=[];
  for (let n=0;n<=Math.min(bank.x,dz?bank.z:Infinity);n++) {
    const from=v(bank.x-n,64,bank.z-n*dz);
    for (const edge of w.edges(from,spec,Goals.stand(land))) {
      if (edge.primitive==='parkour' && key(edge.parkour.takeoff)===key(bank) && key(edge)===key(land)) found.push(edge);
    }
  }
  return found;
}
function parkourRun(config,spec={}) {
  const edges=crossingEdges(parkourWorld(config),spec), edge=edges.at(-1);
  assert.ok(edge,'no crossing for '+JSON.stringify(config));
  const {x,y,z}=edge.from;
  const arena=parkourWorld({...config,start:v(x+.5,y,z+.5)}), {w}=arena;
  const memory=w.engine.memory;memory.scope(w.epoch,'overworld');
  const ex=new Executor({...w.host,memory},routeSpec(spec),{...w.ctx,dimension:'overworld'},{});
  return {...arena,edge,ex,memory};
}
const parkourCases=[
  ['one-cell dry gap',{gap:1}],['two-cell creek',{gap:2,creek:true}],
  ['solid log vault',{gap:1,hurdle:true}],['diagonal ascent',{gap:0,dy:1,diagonal:true}],
  ['diagonal descent',{gap:0,dy:-1,diagonal:true}],['deep diagonal descent',{gap:0,dy:-2,diagonal:true}],
  ['three-cell flat gap',{gap:3},true],['uphill far bank',{gap:1,dy:1},true],
  ['two-cell uphill far bank',{gap:2,dy:1},true],['downhill far bank',{gap:2,dy:-1},true],
  ['diagonal gap',{gap:1,diagonal:true},true],
  ['two-cell diagonal gap',{gap:2,diagonal:true},true],
];
for (const [label,config,long=false] of parkourCases) test('parkour physics crosses '+label,async()=>{
  const spec={...safe,allowLongParkour:long}, {w,edge,ex,land}=parkourRun(config,spec);
  if (config.gap===3) assert.ok(edge.parkour.runUpCells.length>=2);
  assert.equal(edge.motion,'parkour');assert.equal(key(edge.parkour.from),key(edge.from));
  let inFlight=false,launches=0;const contacts=[];
  w.bot.on('physicsTick',()=>{
    const e=w.bot.entity;
    if (w.controls.jump && !e.onGround && !inFlight) {inFlight=true;launches++;}
    if (inFlight && e.onGround) {contacts.push(e.position.clone());inFlight=false;}
    assert.ok(!e.isInWater && !e.isInLava && !e.isCollidedHorizontally);
    assert.ok(!e.isCollidedVertically || e.onGround,'hit a ceiling');
  });
  await ex.step(edge,ex.stance());
  assert.ok(launches && launches===contacts.length,'each actual launch must have a verified touchdown');
  // Preparation hops, if any, must land on the dry runway. The crossing
  // itself may not touch the hurdle, creek or a lower intermediate support.
  for (const contact of contacts.slice(0,-1))
    assert.ok(edge.parkour.runUpCells.some(c=>key(c)===key(contact.floored()) && c.y===contact.y));
  const crossingLanding=contacts.at(-1);
  assert.equal(key(crossingLanding.floored()),key(land));assert.equal(crossingLanding.y,land.y);
  assert.equal(key(ex.stance()),key(land));assert.ok(w.bot.entity.onGround);
  assert.ok(Math.hypot(w.bot.entity.velocity.x,w.bot.entity.velocity.z)<.045,'must settle on the landing');
  assert.ok(!Object.values(w.controls).some(Boolean));assert.equal(w.bot.jumpQueued,false);
  assert.deepEqual(w.writes,[]);
});

test('parkour A* executes a run-up-included edge across an otherwise impassable creek',async t=>{
  const {w,land}=parkourWorld({gap:2,creek:true,narrow:true}), steps=[];
  const step=Executor.prototype.step;
  t.mock.method(Executor.prototype,'step',function(edge,...args){
    if (edge.parkour) steps.push(edge);return step.call(this,edge,...args);
  });
  const r=await w.go(land,{...safe,allowWater:false,allowSprintJump:false});
  reached(r);assert.equal(steps.length,1);assert.equal(key(steps[0]),key(land));
  assert.ok(steps[0].cost>0 && Number.isFinite(steps[0].cost));
  assert.deepEqual(w.writes,[]);
});

test('parkour A* crosses a three-cell gap from its ordinary walking approach, not a seeded launch state',async t=>{
  const {w,land}=parkourWorld({gap:3,narrow:true}), successes=[];
  const step=Executor.prototype.step;
  t.mock.method(Executor.prototype,'step',async function(edge,...args){
    const result=await step.call(this,edge,...args);
    if (edge.parkour) successes.push(edge);return result;
  });
  reached(await w.go(land,{allowLongParkour:true,allowWater:false}));
  assert.ok(successes.some(e=>key(e)===key(land) && e.parkour.runUpCells.length>=2));
  assert.ok(w.poses.every(p=>p.y>=64),'must never fall into the trench');
  assert.ok(!Object.values(w.controls).some(Boolean));
});

test('both parkour policies reject unloaded or unsupported crossings and clipped shoulders while pricing pit risks',()=>{
  const baseline=crossingEdges(parkourWorld(),{allowLongParkour:true})[0];
  assert.ok(baseline);
  for (const [label,change] of [
    ['lava pit bottom',({w,bank})=>w.put(bank.offset(1,-2,0),'lava')],
    ['four-block pit',({w,bank})=>{for (let y=60;y<=63;y++) w.put(v(bank.x+1,y,bank.z),'air');}],
    ['void',({w,bank})=>{for (let y=-64;y<=63;y++) w.put(v(bank.x+1,y,bank.z),'void_air');}],
  ]) {
    const arena=parkourWorld();change(arena);
    const edges=crossingEdges(arena,{allowLongParkour:true});
    assert.ok(edges.length>0 && edges[0].cost>baseline.cost,label+' should price extra risk');
  }
  const rejects=[
    ...['lava','fire','soul_fire','cactus','pointed_dripstone','magma_block','campfire','sweet_berry_bush','powder_snow']
      .map(block=>[block+' in arc',({w,bank})=>w.put(bank.offset(1,0,0),block)]),
    ['unloaded pit bottom',({w,bank})=>w.put(bank.offset(1,-3,0),null)],
    ['unloaded lip wall',({w,bank})=>w.put(bank.offset(0,-2,0),null)],
    ['low ceiling',({w,bank})=>w.put(bank.offset(1,2,0),'stone')],
    ['ice bank',({w,bank})=>w.put(bank.offset(0,-1,0),'blue_ice')],
    ['ice landing',({w,land})=>w.put(land.offset(0,-1,0),'packed_ice')],
    ...['oak_fence','cobblestone_wall'].map(block=>[block,({w,bank})=>w.put(bank.offset(1,0,0),block)]),
  ];
  for (const [label,change] of rejects) {
    const arena=parkourWorld();change(arena);
    for (const long of [false,true])
      assert.equal(crossingEdges(arena,{allowLongParkour:long}).length,0,label+' long='+long);
  }
  const clipped=parkourWorld({gap:0,dy:1,diagonal:true});
  for (const y of [64,65,66,67]) clipped.w.put(v(clipped.bank.x+1,y,clipped.bank.z),'bedrock');
  assert.equal(crossingEdges(clipped,{allowLongParkour:true}).length,0,'diagonal shoulder wall');
  const creek=parkourWorld({gap:1,dy:-1,depth:1,creek:true}), long={allowLongParkour:true};
  assert.ok(crossingEdges(creek,long).length,'known shallow creek with a lower bank');
  creek.w.put(creek.bank.offset(0,-2,0),null);
  assert.equal(crossingEdges(creek,long).length,0,'unknown retaining wall beside the level creek bed');
});

test('extended jumps honor allowLongParkour opt-out and require a verified runway',()=>{
  const flat=new World({length:20,width:18});
  assert.ok(flat.edges(v(7,64,6),{allowLongParkour:true}).every(e=>!e.parkour));
  for (const config of [{gap:3},{gap:1,dy:1},{gap:1,dy:-1},{gap:1,diagonal:true}]) {
    const arena=parkourWorld(config);
    assert.ok(crossingEdges(arena).length);
    assert.equal(crossingEdges(arena,{allowLongParkour:false}).length,0);
    assert.equal(crossingEdges(arena,{allowLongParkour:true,allowParkour:false}).length,0);
  }
  const arena=parkourWorld({gap:3});
  for (let n=1;n<=4;n++) arena.w.put(arena.bank.offset(-n,-1,0),'ice');
  assert.equal(crossingEdges(arena,{allowLongParkour:true}).length,0,'isolated launch block');
  assert.equal(crossingEdges(parkourWorld({gap:1,dy:-2}),{maxDropDown:1}).length,0,'stricter trip drop budget');
  assert.ok(crossingEdges(parkourWorld({gap:1,depth:2}),{maxDropDown:1}).length>0,'level crossing over deep pit does not drop into pit');
});

test('parkour forecast isolates every modifier and rejects uncertain simulator reads and arc-only entities',async()=>{
  const {w,edge,ex,memory}=parkourRun({gap:2,creek:true}), {bot,terrain,verifier}=w;
  const speed=w.physics.movementSpeedAttribute, modifier={uuid:'test-speed',amount:0,operation:0};
  bot.entity.attributes={[speed]:{value:.1,modifiers:[modifier]}};
  const simulate=w.physics.simulatePlayer;
  let audit=false, extraRead, audited=0;
  w.physics.simulatePlayer=(state,world)=>{
    if (audit) {
      assert.notEqual(state.attributes[speed],bot.entity.attributes[speed]);
      const copy=state.attributes[speed].modifiers.find(m=>m.uuid===modifier.uuid);
      assert.ok(copy);assert.notEqual(copy,modifier);audited++;
      if (extraRead) world.getBlock(extraRead);
    }
    return simulate(state,world);
  };
  let checked=false;
  w.onTick=()=>{
    if (checked || !w.controls.jump || !bot.entity.onGround) return;
    checked=true;audit=true;
    const before=structuredClone(bot.entity.attributes), pos=bot.entity.position, vel=bot.entity.velocity;
    const opts={bot,terrain,macro:edge.parkour,entities:ex.entities(),verifier,memory};
    const proof=forecastParkour(opts);
    assert.ok(proof && audited>0,'an actual pre-launch state must have a valid forecast');
    assert.deepEqual(bot.entity.attributes,before);
    assert.equal(bot.entity.position,pos);assert.equal(bot.entity.velocity,vel);
    // An entity at the apex can intersect the airborne player's head without
    // ever intersecting a floor-height ray from the bank to the landing.
    const apex=proof.frames.reduce((high,f)=>high.position.y>f.position.y?high:f).position;
    assert.ok(apex.y>64.8);
    const obstacle={type:'mob',position:v(apex.x,apex.y+1.45,apex.z),height:.3,width:.45};
    const occupied=new EntityIndex({obstacle},bot.entity);
    assert.equal(forecastParkour({...opts,entities:occupied}),null);
    const moves=new NavigationMovements({spec:routeSpec(safe),terrain:terrain.cached(),entities:occupied});
    assert.ok(![...moves.neighbors(edge.from)].some(e=>e?.parkour && e.signature===edge.signature));
    // The simulator also samples neighbouring blocks. Even reads outside the
    // geometric prefilter must fail closed instead of quietly returning air.
    extraRead=v(17,69,3);
    for (const source of ['uncertain','door','unloaded','terrain','raw']) {
      if (source==='uncertain') verifier.uncertainCells.add(key(extraRead));
      if (source==='door') memory.markDoor(extraRead,'oak_door');
      if (source==='unloaded' || source==='raw') w.put(extraRead,null);
      const view=Object.create(terrain);
      if (source==='terrain') view.at=p=>key(p)===key(extraRead)?terrain.describe(null):terrain.at(p);
      if (source==='raw') view.at=p=>key(p)===key(extraRead)?terrain.describe('air'):terrain.at(p);
      assert.equal(forecastParkour({...opts,terrain:view}),null,source);
      verifier.uncertainCells.delete(key(extraRead));memory.resolveDoor(extraRead);w.put(extraRead,'air');
    }
    extraRead=null;audit=false;
    assert.deepEqual(bot.entity.attributes,before);
    assert.equal(bot.entity.position,pos);assert.equal(bot.entity.velocity,vel);
  };
  await ex.step(edge,ex.stance());assert.equal(checked,true);
});

test('a failed macro is scoped to its entire footprint, including pit bottom and braking runout',()=>{
  const {w,edge,memory}=parkourRun({gap:3},{allowLongParkour:true});
  const macro=edge.parkour;
  assert.ok(macro.runOutCells.length>0);assert.ok(macro.runUpCells.length>=2);
  const remember=()=>memory.remember(edge.from,edge,edge.signature);
  const has=()=>memory.has(edge.from,edge,edge.signature);
  const change=pos=>memory.serverBlock({epoch:w.epoch,dimension:'overworld',pos});
  const bottom=v(macro.takeoff.x+2,61,macro.takeoff.z), out=macro.runOutCells.at(-1);
  for (const pos of [bottom,{...out,y:out.y-1},macro.runUpCells[0]]) {
    remember();assert.ok(has());
    change(v(1000));assert.ok(has());
    change(pos);assert.equal(has(),false,key(pos));
  }
  const spec=routeSpec({allowLongParkour:true});
  assert.ok(verifyParkour(w.terrain,macro,spec));
  w.put(bottom,'stone');
  const fresh=crossingEdges({w,bank:macro.takeoff,land:macro.landing,dz:0},spec)
    .find(candidate=>key(candidate.from)===key(edge.from));
  assert.ok(fresh);assert.notEqual(fresh.signature,edge.signature,'known bottom state contributes to signature');
  w.put(bottom,'magma_block');assert.equal(verifyParkour(w.terrain,macro,spec),false);
});

test('a parkour takeoff revoked during acceleration stops and passively coasts on the bank',async()=>{
  for (const cause of ['food','landing','entity']) {
    const {w,edge,ex,bank,land}=parkourRun({gap:3},{allowLongParkour:true});
    let revoked=false;
    w.onTick=()=>{
      if (revoked || !w.controls.forward) return;
      revoked=true;
      if (cause==='food') w.bot.food=3;
      if (cause==='landing') {w.put(land.offset(0,-1,0),'ice');ex.invalidate(land.offset(0,-1,0));}
      if (cause==='entity') {
        w.bot.entities.mob={type:'mob',position:v(bank.x+2,65,bank.z+.5),width:1,height:2};
        ex.entityChanged();
      }
    };
    await assert.rejects(ex.step(edge,ex.stance()));assert.equal(revoked,true);
    assert.ok(!w.inputs.some(([,k,on])=>k==='jump' && on),cause);
    assert.ok(!Object.values(w.controls).some(Boolean));
    await w.sleep(500);
    assert.ok(w.bot.entity.position.x<bank.x+1 && w.bot.entity.onGround,cause+' drifted off the bank');
  }
});

test('parkour midair abort clears controls and jumpQueued before another physics tick',async()=>{
  const {w,land}=parkourWorld({gap:2,creek:true,narrow:true}), controller=new AbortController();
  w.ctx.signal=controller.signal;
  let aborted=false;
  w.onTick=()=>{
    if (aborted || w.bot.entity.position.y<=64.3) return;
    assert.equal(w.bot.entity.onGround,false);
    w.bot.jumpQueued=true;controller.abort();aborted=true;
    assert.ok(!Object.values(w.controls).some(Boolean));assert.equal(w.bot.jumpQueued,false);
  };
  const r=await w.go(land,{allowWater:false,allowSprintJump:false});
  assert.equal(aborted,true);assert.equal(r.reason,'interrupted');
  assert.equal(getEventListeners(controller.signal,'abort').length,0);
});

test('a changed stop generation in flight fences every subsequent parkour frame',async()=>{
  const {w,land}=parkourWorld({gap:2,creek:true,narrow:true});
  w.ctx.stopGeneration=w.stopGeneration=4;
  let stoppedAt;
  w.onTick=()=>{
    if (stoppedAt!==undefined || w.bot.entity.position.y<=64.3) return;
    w.bot.jumpQueued=true;w.stopGeneration++;stoppedAt=w.ms;
  };
  const r=await w.go(land,{allowWater:false,allowSprintJump:false});
  assert.equal(r.reason,'interrupted');assert.equal(w.ms,stoppedAt);
  assert.ok(!w.inputs.some(([ms,,on])=>ms>=stoppedAt && on));
  assert.ok(!Object.values(w.controls).some(Boolean));assert.equal(w.bot.jumpQueued,false);
});

test('a forcedMove in parkour flight releases the frame and replans without replaying the failed macro',async t=>{
  const {w,bank,land}=parkourWorld({gap:2,creek:true,narrow:true}), memory=w.engine.memory;
  let current,failed,corrected=false,remembered=false;
  const step=Executor.prototype.step, remember=memory.remember.bind(memory);
  t.mock.method(Executor.prototype,'step',function(edge,...args){
    if (edge.parkour) {
      if (remembered) assert.notEqual(memory.id(edge.from,edge,edge.signature),failed);
      current=edge;
    }
    return step.call(this,edge,...args);
  });
  memory.remember=(from,to,signature,...args)=>{
    remember(from,to,signature,...args);
    if (corrected && to.parkour) {
      assert.ok(memory.has(from,to,signature,args[1]));remembered=true;
    }
  };
  w.onTick=()=>{
    const e=w.bot.entity;
    if (!current || corrected || e.position.y<64.3) return;
    corrected=true;failed=memory.id(current.from,current,current.signature);
    w.inPhysics=true;
    try {e.position=bank.offset(-1.5,0,.5);e.velocity=v(0,0,0);e.onGround=true;}
    finally {w.inPhysics=false;}
    w.bot.jumpQueued=true;w.bot.emit('forcedMove');
    assert.ok(!Object.values(w.controls).some(Boolean));assert.equal(w.bot.jumpQueued,false);
  };
  const r=await w.go(land,{allowWater:false,allowSprintJump:false});
  assert.ok(corrected && remembered);assert.ok(r.timing.searches>=2);
  assert.ok(w.bot.entity.onGround && !Object.values(w.controls).some(Boolean));
  assert.equal(w.bot.listenerCount('forcedMove'),0);
});

test('parkour tick sequence ignores timeout/abort wakeups and counts one actual host physics tick',async()=>{
  const w=new World(), {signal}=new AbortController();
  const ex=new Executor({...w.host,sleep:undefined},routeSpec(safe),
    {signal,guard(){},deadlineMs:1},{});
  assert.equal(ex.tickSeq,0);
  await ex.tick();assert.equal(ex.tickSeq,0);
  const waiting=ex.tick();w.bot.emit('physicsTick');await waiting;
  assert.equal(ex.tickSeq,1);assert.equal(w.bot.listenerCount('physicsTick'),0);
  assert.equal(getEventListeners(signal,'abort').length,0);
  const sim=new Executor(w.host,routeSpec(safe),w.ctx,{});
  await sim.tick();assert.equal(sim.tickSeq,1); // host.sleep also emits physicsTick; do not double count.
});

test('two physics ticks in one event-loop turn release the first input and reject the missed parkour frame',async()=>{
  const {w,edge,memory}=parkourRun({gap:2,creek:true});
  const ex=new Executor({...w.host,sleep:undefined,memory},routeSpec(safe),w.ctx,{});
  let caught;
  const once=w.bot.once.bind(w.bot);
  w.bot.once=(event,fn)=>{
    const ret=once(event,fn);
    if (event==='physicsTick') setImmediate(()=>{
      const launch=w.controls.jump, before=ex.tickSeq;
      void w.sleep(50); // Physics and event emission happen synchronously in World.
      if (launch && !caught) {
        caught={first:ex.tickSeq-before,controls:{...w.controls},jumpQueued:w.bot.jumpQueued};
        void w.sleep(50); // No intervening microtask for the executor to run.
        caught.both=ex.tickSeq-before;
      }
    });
    return ret;
  };
  await assert.rejects(ex.step(edge,ex.stance()),{reason:'changed'});
  assert.equal(caught.first,1);assert.equal(caught.both,2);
  for (const name of ['forward','back','left','right','jump']) assert.equal(caught.controls[name],false,name);
  assert.equal(caught.jumpQueued,false);
  assert.ok(!Object.values(w.controls).some(Boolean));assert.equal(w.bot.listenerCount('physicsTick'),0);
});

test('flat-area constraints and missing physics independently disable both macro policies',async t=>{
  const active=[], original=TripPlanner.prototype.plan;
  t.mock.method(TripPlanner.prototype,'plan',function(...args){
    active.push([this.spec.allowParkour,this.spec.allowLongParkour]);return original.apply(this,args);
  });
  for (const reason of ['ordinary','flatArea','missingPhysics']) {
    const w=new World({length:10}),goal=Goals.stand(v(7));
    if (reason==='flatArea') goal.constraints={flatArea:()=>true};
    if (reason==='missingPhysics') w.bot.physics={};
    active.length=0;
    const r=await w.engine.probe(goal,{allowParkour:true,allowLongParkour:true},w.ctx);
    assert.equal(r.diagnosis.code,'route_available');assert.deepEqual(w.inputs,[]);
    assert.deepEqual(active,[reason==='ordinary'?[true,true]:[false,false]],reason);
  }
});

test('review: 2-high ceiling before a +1 rise clears overhead before launching and corridorChanged handles rollover',async()=>{
  const w=new World({length:10,width:1,ceiling:72,start:v(.5,64,.5)});
  w.put(v(4,66,0),'stone');
  w.put(v(6,64,0),'stone');
  w.put(v(7,64,0),'stone');
  const r=await w.go(v(7,65,0));
  reached(r);
  assert.ok(r.timing.searches<=2,JSON.stringify(r.timing));

  const ex=new Executor(w.host,routeSpec(safe),w.ctx,{});
  const baseSeq=ex.changeSeq, box=[0,63,0,2,66,2];
  ex.invalidate(v(1,64,0));
  for (let i=0;i<140;i++) ex.invalidate(v(50+i,64,0));
  assert.equal(ex.corridorChanged(baseSeq,box),true);
});

test('short-horizon planning bounds distant goal expansion and reaches target across multi-round live replans',async t=>{
  const w=new World({length:27,width:3,ceiling:67,start:v(1.5,64,1.5)});
  w.bot.food=20;
  for (let z=0;z<3;z++) for (let y=64;y<=66;y++) {
    w.put(v(4,y,z),'dirt');
    w.put(v(20,y,z),'dirt');
  }
  for (let y=64;y<=65;y++) {
    w.put(v(9,y,1),'bedrock');
    w.put(v(13,y,0),'bedrock');
    w.put(v(13,y,2),'bedrock');
  }

  const plans=[], origPlan=TripPlanner.prototype.plan;
  t.mock.method(TripPlanner.prototype,'plan',async function(start,moves,goal,opts){
    const plan=await origPlan.call(this,start,moves,goal,opts);
    plans.push({start:xyz(start),plan});
    return plan;
  });

  const target=v(24,64,1);
  const r=await w.go(target,wild);
  reached(r);
  assert.ok(r.timing.searches<=4,JSON.stringify({searches:r.timing.searches,plans:plans.length}));
  for (const {plan} of plans) if (plan.kind==='prefix')
    assert.ok(plan.path.every(e=>!e.toBreak.length && !e.toPlace.length),'unproved segment must not edit');
  assert.ok(w.writes.some(([op,cellKey])=>op==='dig' && cellKey.startsWith('4,')));
  assert.ok(w.writes.some(([op,cellKey])=>op==='dig' && cellKey.startsWith('20,')));
});

test('large zero-edit detour (> 1.45x direct cost) triggers near-horizon edit comparison and picks shorter dig route',async t=>{
  const w=new World({length:18,width:25,ceiling:67,start:v(1.5,64,1.5)});
  w.bot.food=20;
  for (let z=0;z<23;z++) for (let y=64;y<=66;y++) w.put(v(4,y,z),'dirt');

  const plans=[], origPlan=TripPlanner.prototype.plan;
  t.mock.method(TripPlanner.prototype,'plan',async function(start,moves,goal,opts){
    const plan=await origPlan.call(this,start,moves,goal,opts);
    plans.push(plan);
    return plan;
  });

  const r=await w.go(v(15,64,1),wild);
  reached(r);
  assert.ok(plans.length>=1);
  assert.ok(plans.some(plan=>plan.kind==='goal' && plan.path.some(e=>e.toBreak?.some(b=>b.x===4))),
    'the completed route must select the cut over the large detour');
  assert.ok(w.writes.some(([op,cellKey])=>op==='dig' && cellKey.startsWith('4,')));
  assert.ok(w.poses.every(p=>p.z<10),'expected direct dig route without taking the huge detour');
});

test('Codex #5: away-first U-corridor with edit beyond first horizon returns localHorizon prefix and reaches goal across multi-round replans',async t=>{
  // Walled U-shaped corridor:
  //   z=0 (x=0..18 open; x=19..41 bedrock): start at (18,64,0) must walk 18 blocks (-x) away from goal (39,64,2)
  //   z=1 (x=1..41 bedrock): divider open only at U-turn x=0
  //   z=2 (x=0..41 open, with 1-block dirt wall at (36,64,2) under (36,66,2) bedrock at distance ~18.1 > 16 from start)
  // Total corridor route: 18 + 2 + 39 = 59 edges.
  const makeCorridor=()=>{
    const w=new World({length:42,width:3,ceiling:67,start:v(18.5,64,.5)});
    w.bot.food=20;
    for (let x=19;x<42;x++) for (let y=64;y<=66;y++) w.put(v(x,y,0),'bedrock');
    for (let x=1;x<42;x++) for (let y=64;y<=66;y++) w.put(v(x,y,1),'bedrock');
    w.put(v(36,64,2),'dirt');
    w.put(v(36,66,2),'bedrock');
    return w;
  };

  const target=v(39,64,2);
  const directWorld=makeCorridor();
  const goal=navigationGoal(Goals.stand(target),directWorld.terrain);
  // Euclidean goal.heuristic strictly increases across radius 16 along the away-first lane.
  let prevH=goal.heuristic(v(18,64,0));
  for (let x=17;x>=2;x--) {
    const h=goal.heuristic(v(x,64,0));
    assert.ok(h>prevH,`expected strictly increasing heuristic at x=${x}: ${h} > ${prevH}`);
    prevH=h;
  }

  const s=routeSpec(wild);
  const moves=new NavigationMovements({
    terrain:directWorld.terrain.cached(),
    spec:s,
    blockPolicy:directWorld.policy,
    worldProfile:'local',
    dimension:'overworld',
    goal,
    memory:new TripMemory(),
    entities:new EntityIndex(),
    hasTool:b=>toolAdmits(directWorld.host,b),
    sprintAvailable:true,
  });
  const planner=new TripPlanner({
    spec:s,
    timing:{cpuMs:0,maxSliceMs:0,slices:0,searches:0,expanded:0,prefixes:0},
    now:()=>performance.now(),
    guard:()=>{},
  });
  const start=startMove(moves.graph.identify(v(18,64,0)),s.maxBreak,s.maxPlace,0);
  const firstPlan=await planner.plan(start,moves,goal,{prefix:true});
  assert.equal(firstPlan.kind,'prefix');
  assert.equal(firstPlan.localHorizon,true);
  assert.ok(firstPlan.path.length>=8 && firstPlan.path.length<=16,JSON.stringify({len:firstPlan.path.length}));
  assert.ok(firstPlan.path[0].x<18 && firstPlan.path.at(-1).x<18,'first steps must walk away from final goal');
  assert.ok(goal.heuristic(firstPlan.path[0])>goal.heuristic(v(18,64,0)));

  const w=makeCorridor();
  const plans=[], origPlan=TripPlanner.prototype.plan;
  t.mock.method(TripPlanner.prototype,'plan',async function(st,mv,gl,opts){
    const plan=await origPlan.call(this,st,mv,gl,opts);
    plans.push({start:xyz(st),plan});
    return plan;
  });

  const r=await w.go(target,wild);
  reached(r);
  assert.equal(r.edits.broken,1);
  assert.ok(r.timing.searches>=2 && plans.length>=2,JSON.stringify({searches:r.timing.searches,plans:plans.length}));
  assert.equal(plans[0].plan.kind,'prefix');
  assert.equal(plans[0].plan.localHorizon,true);
  assert.ok(plans[0].plan.path[0].x<18);
  assert.deepEqual(w.writes,[['dig','36,64,2']]);
  assert.ok(w.poses.some(p=>p.x<2 && p.z<1),'expected traversal to U-turn before approaching goal');
});

test('P0+P1 terrain stateId reader, fenced sentinel, smooth groundCorridor, and property-based breakable',async()=>{
  // 1. Direct column section stateId reader with zero blockAt allocations.
  const slabId=data.blocksByName.stone_slab.minStateId;
  const stoneId=data.blocksByName.stone.defaultState;
  const airId=data.blocksByName.air.defaultState;
  let blockAtCalls=0;
  const colSource={
    getLoadedColumn(cx,cz){
      if (cx!==0 || cz!==0) return undefined;
      return {minY:0,sections:[null,null,null,null,{data:{get(idx){
        const y=idx>>8, z=(idx>>4)&15, x=idx&15;
        if (y===0 && x===1 && z===0) return slabId;
        if (y===0 && x===0 && z===0) return stoneId;
        return airId;
      }}}]};
    },
    blockAt(){ blockAtCalls++; throw new Error('unexpected fallback'); },
  };
  const tv=new TerrainView(colSource,data);
  assert.equal(tv.at({x:1,y:64,z:0}).name,'stone_slab');
  assert.equal(tv.at({x:0,y:64,z:0}).name,'stone');
  assert.equal(tv.at({x:16,y:64,z:0}).loaded,false);
  assert.equal(blockAtCalls,0);

  // 2. Fenced sentinel triggers write_fence rather than unloaded.
  const fw=new World({length:5,ceiling:66});
  fw.verifier.uncertainCells.add('1,64,0');
  const fr=await fw.go(v(3));
  assert.equal(fr.reason,'write_fence');
  assert.equal(fr.effects,'confirmed');

  // 3. Smooth groundCorridor continuity across dirt_path, slabs, stairs, snow.
  const cw=new World({length:8,ceiling:68});
  cw.put(v(1,63),'dirt_path');
  cw.put(v(2,63),'air'); cw.put(v(2,63),'stone_slab');
  cw.put(v(3,63),'oak_stairs');
  cw.put(v(4,63),'stone'); cw.put(v(4,64),'snow',{layers:2});
  assert.ok(groundCorridor(cw.terrain,{x:.5,y:64,z:.5},{x:1.5,y:63.9375,z:.5}));
  assert.ok(groundCorridor(cw.terrain,{x:2.5,y:63.5,z:.5},{x:3.5,y:64,z:.5}));
  assert.ok(groundCorridor(cw.terrain,{x:3.5,y:64,z:.5},{x:4.5,y:64.125,z:.5}));
  cw.put(v(5,63),'lava');
  assert.equal(groundCorridor(cw.terrain,{x:4.5,y:64.125,z:.5},{x:5.5,y:64,z:.5}),false);

  // 4. Property-based breakable & expanded naturalScaffolds.
  for (const ok of ['stone','deepslate','tuff','oak_log','basalt','soul_sand'])
    assert.equal(breakable(cw.terrain.describe(ok)),true,ok);
  for (const no of ['bedrock','obsidian','chest','spawner','nether_portal','dragon_egg'])
    assert.equal(breakable(cw.terrain.describe(no)),false,no);
  for (const s of ['cobblestone','cobbled_deepslate','deepslate','tuff','oak_planks'])
    assert.ok(naturalScaffolds.includes(s),s);
});

test('P0+P1 executor path-scoped invalidation, dig compatibility, geometry non-full support, and engine frontier progression',async()=>{
  // 1. Path-scoped invalidation ignores >128 distant cell updates and catches on-path cell edits.
  const w=new World({length:8,width:8,ceiling:68});
  const ex=new Executor(w.host,routeSpec(safe),w.ctx,{});
  const view=w.terrain.cached();
  view.at(v(5,64,5));
  const path=[v(1,64,0),v(2,64,0),v(3,64,0)].map((to,i)=>({...to,from:v(i,64,0),toBreak:[],toPlace:[],toUse:[]}));
  const plan={kind:'goal',path,view,seq:ex.changeSeq};
  for (let i=0;i<200;i++) ex.invalidate(v(5,64,5));
  assert.equal(ex.snapshotChanged(plan,0),false);
  ex.invalidate(v(2,65,0));
  assert.equal(ex.snapshotChanged(plan,0),true);

  // 2. Executor.dig handles already-cleared passable block and compatible diggable swap.
  const dw=new World({length:5,ceiling:66});
  const pick={name:'iron_pickaxe',slot:36,type:data.itemsByName.iron_pickaxe.id,maxDurability:250,durabilityUsed:0};
  dw.bot.heldItem=pick;
  dw.bot.inventory.slots[36]=pick;
  dw.host.body.authoritativeCount=()=>1;
  dw.host.toolSnapshot=()=>({usableTools:[pick],heldSlot:36,effects:[]});
  const dex=new Executor(dw.host,routeSpec(wild),dw.ctx,{});
  await dex.dig(v(1),dw.terrain.describe('stone'),()=>{},'iron_pickaxe'); // already air -> no-op
  assert.deepEqual(dw.writes,[]);
  dw.put(v(1),'stone');
  const origPrepareDig=dw.host.prepareDig;
  let swapped=false;
  dw.host.prepareDig=async b=>{
    await origPrepareDig?.(b);
    if (!swapped) { swapped=true; dw.put(v(1),'andesite'); }
  };
  reached(await dw.go(v(3),wild));
  assert.ok(swapped);
  assert.deepEqual(dw.writes,[['dig','1,64,0']]);

  // 3. WorkGeometry allows placing against non-full solid slab faces up to planningCap 4.0 and live cap 4.4.
  const gw=new World({length:8,ceiling:68});
  gw.put(v(4,63),'stone_slab');
  gw.put(v(5,63),'stone_slab');
  const g=new WorldGeometry(gw.terrain);
  const pose={feet:{x:.5,y:64,z:.5},width:.6,height:1.8,eyeHeight:1.62};
  assert.ok(g.hit('place',pose,v(4,64,0),{planning:true}));
  assert.equal(g.hit('place',pose,v(5,64,0),{planning:true}),null);
  assert.ok(g.hit('place',{feet:{x:1.4,y:64,z:.5},width:.6,height:1.8,eyeHeight:1.62},v(5,64,0)));

  // 4. Engine confirms effects when blocked unmoved, avoids single-goal exclusion, and advances along unloaded frontier.
  const uw=new World({length:8,ceiling:66});
  for (let x=4;x<8;x++) for (let y=63;y<66;y++) uw.put(v(x,y),null);
  uw.onTick=()=>{
    if (uw.ms===100) {
      for (let x=4;x<8;x++) uw.put(v(x,63),'stone');
      for (let x=4;x<8;x++) for (let y=64;y<66;y++) uw.put(v(x,y),'air');
      uw.bot.emit('chunkColumnLoad',{x:0,z:0});
    }
  };
  const ur=await uw.go(v(6));
  assert.equal(ur.reached,true);
  assert.ok(ur.frontier);
});

test('R2-Nav: stepJump ignores geometry-preserving state toggles (redstone_lamp lit) but aborts immediately on solid obstruction or missing support',async t=>{
  // 1. redstone_lamp lit: false -> true inside stepJump corridor keeps controls active and finishes without replan.
  const w=new World({length:4,width:1,ceiling:72,start:v(.5,64,.5)});
  w.put(v(1,64,0),'redstone_lamp',{lit:false});
  const ex=new Executor(w.host,routeSpec(safe),w.ctx,{});
  w.on('serverBlock',p=>ex.invalidate(p.pos));
  const clearSpy=t.mock.method(ex,'clear');
  let toggled=false;
  w.onTick=()=>{
    if (!toggled && w.controls.jump) {
      toggled=true;
      w.put(v(1,64,0),'redstone_lamp',{lit:true});
      w.receipt(v(1,64,0));
      assert.equal(clearSpy.mock.callCount(),0);
    }
  };
  assert.equal(await ex.motion.stepJump(v(0,64,0),v(1,65,0)),null);
  assert.ok(toggled);
  assert.equal(clearSpy.mock.callCount(),0);
  assert.equal(key(ex.stance()),'1,65,0');

  const navWorld=new World({length:4,width:1,ceiling:72,start:v(.5,64,.5)});
  navWorld.put(v(1,64,0),'redstone_lamp',{lit:false});
  const {clears}=motionTrace(navWorld);
  let navToggled=false;
  navWorld.onTick=()=>{
    if (!navToggled && navWorld.controls.jump) {
      navToggled=true;
      navWorld.put(v(1,64,0),'redstone_lamp',{lit:true});
      navWorld.receipt(v(1,64,0));
      assert.equal(clears.length,0);
    }
  };
  const navRes=await navWorld.go(v(1,65,0));
  reached(navRes);
  assert.ok(navToggled);
  assert.equal(navRes.timing.searches,1);

  // 2. Solid obstruction placed inside stepJump corridor aborts and clears controls immediately.
  const obsWorld=new World({length:4,width:1,ceiling:72,start:v(.5,64,.5)});
  obsWorld.put(v(1,64,0),'stone');
  const obsEx=new Executor(obsWorld.host,routeSpec(safe),obsWorld.ctx,{});
  obsWorld.on('serverBlock',p=>obsEx.invalidate(p.pos));
  const obsClearSpy=t.mock.method(obsEx,'clear');
  let obstructed=false;
  obsWorld.onTick=()=>{
    if (!obstructed && obsWorld.controls.jump) {
      obstructed=true;
      obsWorld.put(v(1,65,0),'stone');
      obsWorld.receipt(v(1,65,0));
      assert.ok(obsClearSpy.mock.callCount()>=1);
      assert.ok(!Object.values(obsWorld.controls).some(Boolean));
    }
  };
  assert.equal(await obsEx.motion.stepJump(v(0,64,0),v(1,65,0)),'changed');
  assert.ok(obstructed);

  // 3. Missing support inside stepJump corridor aborts and clears controls immediately.
  const supWorld=new World({length:4,width:1,ceiling:72,start:v(.5,64,.5)});
  supWorld.put(v(1,64,0),'stone');
  const supEx=new Executor(supWorld.host,routeSpec(safe),supWorld.ctx,{});
  supWorld.on('serverBlock',p=>supEx.invalidate(p.pos));
  const supClearSpy=t.mock.method(supEx,'clear');
  let removedSupport=false;
  supWorld.onTick=()=>{
    if (!removedSupport && supWorld.controls.jump) {
      removedSupport=true;
      supWorld.put(v(1,64,0),'air');
      supWorld.receipt(v(1,64,0));
      assert.ok(supClearSpy.mock.callCount()>=1);
      assert.ok(!Object.values(supWorld.controls).some(Boolean));
    }
  };
  assert.equal(await supEx.motion.stepJump(v(0,64,0),v(1,65,0)),'changed');
  assert.ok(removedSupport);
});

test('anti-oscillation prevents A<->B ping-pong on search_budget and followGround deadband avoids reverse flip while braking',async t=>{
  // 1. Anti-oscillation across NavigationEngine rounds when planner hits search_budget with a backward detourFront.
  const w=new World({length:12,width:1,ceiling:67,start:v(4.5,64,.5)});
  for (let y=64;y<=66;y++) w.put(v(5,y,0),'bedrock');
  const visitedRounds=[];
  const origPlan=TripPlanner.prototype.plan;
  t.mock.method(TripPlanner.prototype,'plan',async function(start,moves,goal,opts){
    visitedRounds.push(`${start.x},${start.y},${start.z}`);
    if (start.x===4) {
      let ms=0;
      const p=new TripPlanner({spec:routeSpec({mode:'safe',searchTimeoutMs:5}),timing:{cpuMs:0,maxSliceMs:0,slices:0,expanded:0,searches:0,prefixes:0},
        now:()=>ms,guard(){}});
      p.clock=()=>{ ms+=2; return ms; };
      return origPlan.call(p,start,moves,goal,opts);
    }
    if (start.x===2) {
      // Simulate a second tight budget after the first directed leg.
      let ms=0;
      const slow=new TripPlanner({spec:routeSpec({mode:'safe',searchTimeoutMs:5}),timing:{cpuMs:0,maxSliceMs:0,slices:0,expanded:0,searches:0,prefixes:0},
        now:()=>ms,guard(){}});
      slow.clock=()=>{ ms+=3; return ms; };
      return slow.plan(start,moves,goal,opts);
    }
    return {kind:'failure',reason:'search_budget',stage:'unified'};
  });
  const res=await w.go(v(10,64,0),safe);
  assert.equal(res.reached,false);
  assert.equal(visitedRounds.filter(k=>k==='4,64,0').length,1,'must not revisit 4,64,0 after backing up');
  assert.ok(visitedRounds.filter(k=>k==='2,64,0').length<=1,'must not bounce back and forth to 2,64,0');

  // 2. followGround stop deadband lets momentum settle inside STOP_XZ*0.65 without reversing forward/yaw.
  const bw=new World({length:5,width:1,ceiling:67,start:v(2.60,64,.5)});
  bw.inPhysics=true;
  bw.bot.entity.velocity=v(.06,-.0784,0);
  bw.bot.entity.yaw=-Math.PI/2; // facing +X
  bw.inPhysics=false;
  const ex=new Executor(bw.host,routeSpec(safe),bw.ctx,{});
  const lookYaws=[];
  const origLook=bw.bot.lookAt;
  bw.bot.lookAt=p=>{ origLook(p); lookYaws.push(bw.bot.entity.yaw); };
  assert.deepEqual(await ex.motion.followGround([v(2,64,0)],v(1,64,0)),{reached:true});
  assert.ok(lookYaws.every(yaw=>Math.sin(-yaw)>0),'must never flip camera heading -X inside STOP_XZ deadband');
  assert.ok(!bw.inputs.some(([,k,on])=>on && k==='forward'),'must not press forward while inside stop deadband');
});

test('M2-B | dry localHorizon prefix triggers background continuation, splices smoothly, and rejects stale mid-flight splice',async t=>{
  const makeCorridor=()=>{
    const w=new World({length:42,width:3,ceiling:67,start:v(18.5,64,.5)});
    w.bot.food=20;
    for (let x=19;x<42;x++) for (let y=64;y<=66;y++) w.put(v(x,y,0),'bedrock');
    for (let x=1;x<42;x++) for (let y=64;y<=66;y++) w.put(v(x,y,1),'bedrock');
    w.put(v(36,64,2),'dirt'); w.put(v(36,66,2),'bedrock');
    return w;
  };

  // 1. Dry localHorizon prefix spawns background continuation and splices without stopping at prefix tail.
  const smoothW=makeCorridor(), {clears}=motionTrace(smoothW), plans=[];
  const tick=smoothW.host.sleep;
  smoothW.host.sleep=async ms=>{await tick(ms);await new Promise(resolve=>setImmediate(resolve));};
  const origPlan=TripPlanner.prototype.plan;
  const spy=t.mock.method(TripPlanner.prototype,'plan',async function(st,mv,gl,opts){
    const startX=smoothW.bot.entity.position.x;
    const plan=await origPlan.call(this,st,mv,gl,opts);
    plans.push({start:xyz(st),startX,readyX:smoothW.bot.entity.position.x,plan});
    return plan;
  });
  const res=await smoothW.go(v(39,64,2),wild);
  reached(res);
  assert.equal(plans[0].plan.kind,'prefix');
  assert.equal(plans[0].plan.localHorizon,true);
  assert.ok(!plans[0].plan.path.some(e=>e.toBreak?.length || e.toPlace?.length || e.toUse?.length));
  const tailX=plans[0].plan.path.at(-1).x;
  assert.ok(plans.length>=2 && plans[1].startX>tailX+1,'background suffix must start before reaching prefix tail');
  assert.ok(!clears.some(c=>Math.floor(c.x)===tailX && c.z<1),'must splice smoothly across dry localHorizon tail without clearing');
  spy.mock.restore();

  // 2. If terrain changes mid-flight on the queued suffix, splice is rejected and bot brakes cleanly at tail before replanning.
  const staleW=makeCorridor(), staleTrace=motionTrace(staleW), stalePlans=[];
  const tick2=staleW.host.sleep;
  staleW.host.sleep=async ms=>{await tick2(ms);await new Promise(resolve=>setImmediate(resolve));};
  let injected=false;
  const spy2=t.mock.method(TripPlanner.prototype,'plan',async function(st,mv,gl,opts){
    const plan=await origPlan.call(this,st,mv,gl,opts);
    stalePlans.push(plan);
    if (!injected && stalePlans.length===2 && plan.kind==='prefix') {
      injected=true;
      for (let y=64;y<=66;y++) { staleW.put(v(0,y,2),'bedrock'); staleW.receipt(v(0,y,2)); }
    }
    return plan;
  });
  const staleRes=await staleW.go(v(39,64,2),wild);
  spy2.mock.restore();
  assert.equal(injected,true);
  assert.equal(staleRes.reached,false);
  assert.equal(staleRes.reason,'no_path');
  const staleTail=stalePlans[0].path.at(-1);
  assert.ok(staleTrace.clears.some(c=>Math.floor(c.x)===staleTail.x && c.speed<.045),'must brake at prefix tail when suffix was invalidated');
  assert.ok(staleW.bot.entity.position.z<1,'must not enter blocked z=2 lane after rejecting stale splice');
});

test('M2-B | continuous lookahead steering keeps momentum across corridor bends with minimal clears',async()=>{
  const w=new World({length:12,width:6,start:v(.5,64,1.5)});
  w.bot.food=20;
  const open=new Set(['0,1','1,1','2,1','3,1','3,2','3,3','4,3','5,3','6,3','6,2','6,1','7,1','8,1','9,1']);
  for (let x=0;x<12;x++) for (let z=0;z<6;z++) if (!open.has(`${x},${z}`))
    for (let y=64;y<=66;y++) w.put(v(x,y,z),'bedrock');
  const {ticks,clears}=motionTrace(w);
  const r=await w.go(v(9,64,1),safe);
  reached(r);
  assert.equal(r.timing.searches,1);
  assert.ok(clears.length<=2,`expected <=2 clears across 4 bends, got ${clears.length}`);
  const mid=ticks.filter(p=>p.ms>=300 && p.x<8.2);
  assert.ok(mid.length>10 && mid.every(p=>p.speed>=.045),'must not dead-stop at intermediate corridor bends');
});

test('M2-B | stepJump on clear running stairs preserves forward momentum without mid-air back',async()=>{
  // 1. Climb onto clear flat runout: sprint allowed, zero back presses, continuous forward.
  const runoutW=new World({length:12,ceiling:74});
  runoutW.bot.food=20;
  for (let x=4;x<12;x++) runoutW.put(v(x,64,0),'stone');
  const runTrace=motionTrace(runoutW);
  reached(await runoutW.go(v(10,65,0),safe));
  assert.ok(runTrace.clears.length<=2);
  assert.ok(!runoutW.inputs.some(([,k,on])=>k==='back' && on),'must not press mid-air back on clear step-up runout');
  assert.ok(runoutW.inputs.some(([,k,on])=>k==='sprint' && on));
  assert.ok(runTrace.ticks.filter(p=>p.x>1 && p.x<9).every(p=>p.forward && p.speed>=.045));

  // 2. Consecutive running stairs: no mid-air back, speed remains >= 0.045 throughout climb.
  const stairW=new World({length:12,ceiling:74});
  stairW.bot.food=20;
  for (let x=3;x<=5;x++) for (let y=64;y<64+(x-2);y++) stairW.put(v(x,y,0),'stone');
  for (let x=6;x<12;x++) for (let y=64;y<67;y++) stairW.put(v(x,y,0),'stone');
  const stairTrace=motionTrace(stairW);
  reached(await stairW.go(v(9,67,0),safe));
  assert.ok(!stairW.inputs.some(([,k,on])=>k==='back' && on),'must not press mid-air back on clear stairs');
  assert.ok(stairTrace.ticks.filter(p=>p.x>1.5 && p.x<8).every(p=>p.speed>=.045));
});

test('M2-B | geometry-revision TripMemory stops unexecutable changed loops without masking terminal reasons and skips aligned recenter',async t=>{
  // 1. Repeated static changed failures blacklist in TripMemory without masking terminal no_path, then clear on block update.
  const w=new World({length:5,width:1,ceiling:66});
  const origFollow=Locomotion.prototype.followGround;
  let forceChanged=true;
  const mock=t.mock.method(Locomotion.prototype,'followGround',function(...args){
    if (forceChanged) return {reason:'changed',index:0};
    return origFollow.apply(this,args);
  });
  const blocked=await w.go(v(4),safe);
  assert.equal(blocked.reached,false);
  assert.equal(blocked.reason,'no_path');
  assert.equal(blocked.diagnosis.code,'no_path');
  assert.equal(blocked.diagnosis.transientReason,'changed');
  assert.ok(w.engine.memory.edges.size>=1,'repeated unexecutable edge must be remembered');
  assert.equal(mock.mock.callCount(),1,'unchanged failed entrance is not attempted again');
  assert.ok(blocked.timing.searches<=3,'must terminate via TripMemory instead of 64-round loop');

  forceChanged=false;
  // Persistent block update between trips (even back-to-passable different block) invalidates geometry-scoped TripMemory.
  w.put(v(1,63,0),'stone');
  reached(await w.go(v(4),safe));
  mock.mock.restore();

  // 2. Repeated changed before search_budget must report search_budget, not stale changed.
  const origPlan=TripPlanner.prototype.plan;
  let calls=0;
  const mock2=t.mock.method(Locomotion.prototype,'followGround',()=>({reason:'changed',index:0}));
  const mockPlan=t.mock.method(TripPlanner.prototype,'plan',async function(st,mv,gl,opts){
    calls++;
    if (calls===1) return origPlan.call(this,st,mv,gl,opts);
    return {kind:'failure',reason:'search_budget',stage:'unified'};
  });
  const budgetRes=await new World({length:5,width:1,ceiling:66}).go(v(4),safe);
  assert.equal(budgetRes.reason,'search_budget');
  assert.equal(budgetRes.diagnosis.code,'search_budget');
  assert.equal(budgetRes.diagnosis.transientReason,'changed');
  mock2.mock.restore(); mockPlan.mock.restore();

  // 3. Minor aligned sub-voxel overhang with clear swept corridor enters next edge directly without sneak recenter.
  const overhangW=new World({length:5,width:1,ceiling:68,start:v(1.98,65,.5)});
  for (let x=2;x<=4;x++) overhangW.put(v(x,64,0),'stone');
  assert.equal(overhangW.engine.host ? true : true,true);
  const ex=new Executor(overhangW.host,routeSpec(safe),overhangW.ctx,{});
  assert.equal(ex.stance().recenter,true);
  reached(await overhangW.go(v(4,65,0),safe));
  assert.ok(!overhangW.inputs.some(([,k,on])=>k==='sneak' && on),'aligned overhang must not trigger blocking sneak recenter');
});

test('P1-13 | two-swim-step handoff failure clears movement keys before replanning',async t=>{
  const w=new World({length:6,width:1,ceiling:70,start:v(.5,62.05,.5)});
  for (let x=0;x<6;x++) for (let y=61;y<=64;y++) w.put(v(x,y,0),'water');
  w.bot.entity.onGround=false;

  let planCalls=0, latchedAfterStep1=false, blockedAhead=false;
  const planStates=[];
  const origPlan=TripPlanner.prototype.plan;
  const planSpy=t.mock.method(TripPlanner.prototype,'plan',async function(st,mv,gl,opts){
    planCalls++;
    planStates.push({call:planCalls,forward:w.controls.forward,jump:w.controls.jump,
      anyHeld:Object.values(w.controls).some(Boolean)});
    return origPlan.call(this,st,mv,gl,opts);
  });
  const origStep=Executor.prototype.step;
  const stepSpy=t.mock.method(Executor.prototype,'step',async function(edge,from,mat,checkPlan,opts){
    const ret=await origStep.call(this,edge,from,mat,checkPlan,opts);
    if (!blockedAhead && opts?.clearAfter===false) {
      latchedAfterStep1=w.controls.forward===true || w.controls.jump===true;
      blockedAhead=true;
      for (let y=61;y<=65;y++) {
        w.put(v(edge.x+1,y,0),'bedrock');
        w.receipt(v(edge.x+1,y,0));
      }
    }
    return ret;
  });

  const res=await w.go(v(4,64,0),safe);
  stepSpy.mock.restore();
  planSpy.mock.restore();

  assert.equal(blockedAhead,true,'must exercise consecutive non-edit swim step with clearAfter:false');
  assert.equal(latchedAfterStep1,true,'must reproduce latched movement keys across consecutive swim handoff');
  assert.ok(planCalls>=2,'must trigger replan after step 2 changed handoff failure');
  assert.ok(planStates.every(s=>!s.anyHeld),'every replan makePlan() call must start with all movement keys released');
  assert.equal(res.reached,false);
  assert.equal(res.reason,'no_path');
});

test('1-durability held tool falls back to bare hand for tool-optional blocks and keeps planning snapshot stable',async()=>{
  const t=new TerrainView({rawBlock:()=>'air'}).cached();
  const dirt=t.describe('dirt'), stone=t.describe('stone');
  const dPick=data.itemsByName.diamond_pickaxe;
  const lowPick={name:dPick.name,slot:36,type:dPick.id,itemId:dPick.id,maxDurability:dPick.maxDurability,durabilityUsed:dPick.maxDurability-1};
  const handPick=chooseMiningTool({block:dirt,items:[lowPick],held:lowPick,admitsItem:i=>!i || (i.maxDurability-i.durabilityUsed)>1});
  assert.equal(handPick.item,null);
  assert.equal(handPick.swap,true);
  assert.ok(Number.isFinite(handPick.costMs));

  const w=new World({length:4,ceiling:66});
  w.put(v(1),'dirt'); w.put(v(1,65),'dirt');
  w.bot.heldItem=lowPick;
  w.host.toolSnapshot=()=>({heldSlot:36,usableTools:[lowPick],inventorySeq:w.seq,scope:{epoch:1,dimension:'overworld'}});
  assert.equal(toolAdmits(w.host,dirt,{held:true,liveCheck:true}),false);
  assert.equal(toolAdmits(w.host,stone,{held:false,liveCheck:false}),false);
  w.seq=1;
  const healthyPick={...lowPick,slot:37,durabilityUsed:0};
  w.host.toolSnapshot=()=>({heldSlot:37,usableTools:[healthyPick],inventorySeq:0,scope:{epoch:1,dimension:'overworld'}});
  assert.equal(toolAdmits(w.host,stone,{held:false,liveCheck:false}),true);
  assert.equal(toolAdmits(w.host,stone,{held:false,liveCheck:true}),false);

  const wDig=new World({length:4,ceiling:66});
  wDig.put(v(1),'dirt'); wDig.put(v(1,65),'dirt');
  wDig.host.toolSnapshot=()=>({heldSlot:36,usableTools:[],inventorySeq:wDig.seq,scope:{epoch:1,dimension:'overworld'}});
  wDig.bot.heldItem={name:'stick',slot:36};
  assert.equal(toolAdmits(wDig.host,dirt,{held:true,liveCheck:true}),true);
  reached(await wDig.go(v(3),wild));
  assert.equal(wDig.writes.filter(([op])=>op==='dig').length,2);
});

test('1x1 DigAndPillar ascends under y+3 roof without re-instantiating NavigationMovements in Executor.pillar',async()=>{
  const w=new World({length:2,ceiling:67,material:1});
  w.put(v(0,66),'stone');
  w.put(v(1,64),'bedrock');
  w.put(v(1,65),'bedrock');
  w.stock={cobblestone:1,iron_pickaxe:1};
  w.host.miningCost=()=>120;
  w.host.hasTool=()=>true;
  w.host.bridgeSupply=[{material:'cobblestone',slot:36,count:1,held:true},{material:'dirt',slot:37,count:1,held:false}];
  const origSend=w.sendPlacement;
  let neighborCalls=0;
  const origProto=NavigationMovements.prototype.neighbors;
  NavigationMovements.prototype.neighbors=function*(label){ neighborCalls++; yield* origProto.call(this,label); };
  w.sendPlacement=(packet,ctx)=>{
    if (packet.block==='cobblestone') {
      w.stock.cobblestone--;
      w.writes.push(['place',key(packet.pos)]);
      w.put(packet.pos,packet.block); w.receipt(packet.pos);
      w.emit('serverInventory',{epoch:1,seq:++w.seq});
      return;
    }
    origSend.call(w,packet,ctx);
  };
  let r;
  try {
    for (const [maxBreak,maxPlace] of [[0,1],[1,0]]) {
      const blocked=await w.go(v(0,65,0),{...wild,maxBreak,maxPlace});
      assert.equal(blocked.reached,false);
      assert.deepEqual(w.writes,[]);
    }
    r=await w.go(v(0,65,0),{...wild,maxBreak:1,maxPlace:1});
  } finally {
    NavigationMovements.prototype.neighbors=origProto;
  }
  reached(r);
  assert.deepEqual(w.writes,[['dig','0,66,0'],['place','0,64,0']]);
  assert.equal(r.timing.searches,1);
  assert.ok(neighborCalls>0);
});

test('A non-obstructing partial roof needs no break budget for a pillar',async()=>{
  const w=new World({length:1,ceiling:68,material:1});
  w.put(v(0,66),'oak_trapdoor',{open:true,facing:'north'});
  assert.ok(w.terrain.at(v(0,66)).shapes.length);
  reached(await w.go(v(0,65),{...wild,maxBreak:0,maxPlace:1}));
  assert.deepEqual(w.writes,[['place','0,64,0']]);
});

test('avoidDrops softly detours open space (+6000) without blocking 1-wide tunnels',()=>{
  const openT=new TerrainView({rawBlock:({x,y,z})=>{
    if (x<0||x>4||z<0||z>2||y<63||y>=67) return 'bedrock';
    return y===63?'bedrock':'air';
  }}).cached();
  const blockPolicy=new BlockWritePolicy();
  const openMoves=new NavigationMovements({terrain:openT,spec:routeSpec(safe),blockPolicy,worldProfile:'local',
    dimension:'overworld',goal:Goals.stand(v(4)),avoidDrops:[{x:2.5,y:64,z:.5}]});
  const e0=openMoves.edge(startMove(v(1),0,0),{x:2,y:64,z:0,medium:'ground'},'walk','walk',235);
  const e1=openMoves.edge(startMove(v(1),0,0),{x:1,y:64,z:1,medium:'ground'},'walk','walk',235);
  assert.ok(e0.cost>=6000);
  assert.ok(e1.cost<500);
  const insideMoves=new NavigationMovements({terrain:openT,spec:routeSpec(safe),blockPolicy,worldProfile:'local',
    dimension:'overworld',goal:Goals.stand(v(4)),avoidDrops:[{x:1.5,y:64,z:.5}]});
  const eLeave=insideMoves.edge(startMove(v(1),0,0),{x:3,y:64,z:0,medium:'ground'},'walk','walk',235);
  assert.ok(eLeave.cost<500);
});

test('natural terrain rules: forward falling columns, lateral water inrush, dig from water, and overhead bans',()=>{
  const t=new TerrainView({rawBlock:({x,y,z})=>{
    if (y<=63) return 'bedrock';
    if (x===1 && z===0 && (y===64 || y===65)) return 'sand';
    if (x===0 && z===0 && y===66) return 'stone';
    if (x===0 && z===0 && y===67) return 'sand';
    if (x===2 && z===0 && y===64) return 'stone';
    if (x===2 && z===1 && y===64) return 'water';
    if (x===3 && z===0 && y===64) return 'stone';
    if (x===3 && z===0 && y===65) return 'water';
    return 'air';
  }}).cached();
  const poseAt=p=>({feet:{x:p.x+.5,y:p.y,z:p.z+.5},width:.6,height:1.8,eyeHeight:1.62,onGround:true});
  assert.equal(admitDigWithQuote({terrain:t,pose:poseAt(v(0)),targetPos:v(1,64,0),mockedCostMs:200}).ok,true);
  const cleared=t.withChanges(new Map([[key(v(1,64,0)),t.describe('air')],[key(v(1,65,0)),t.describe('air')]]));
  assert.equal(admitDigWithQuote({terrain:cleared,pose:poseAt(v(1)),targetPos:v(2,64,0),allowWater:true,oxygenLevel:12,mockedCostMs:200}).ok,true);
  assert.equal(admitDigWithQuote({terrain:t,pose:poseAt(v(0)),targetPos:v(0,66,0),mockedCostMs:200}).reason,'unsafe_edit');
  const cleared2=cleared.withChanges(new Map([[key(v(2,64,0)),t.describe('air')]]));
  assert.equal(admitDigWithQuote({terrain:cleared2,pose:poseAt(v(2)),targetPos:v(3,64,0),allowWater:true,oxygenLevel:20,mockedCostMs:200}).reason,'unsafe_edit');

  const moves=new NavigationMovements({terrain:t,spec:routeSpec(wild),blockPolicy:new BlockWritePolicy(),
    worldProfile:'local',dimension:'overworld',goal:Goals.stand(v(4)),hasTool:()=>true,miningCost:()=>200,oxygenLevel:12});
  const sandEdge=[...moves.neighbors(startMove(v(0),16,0))].find(e=>e?.x===1 && e.y===64 && e.z===0);
  assert.ok(sandEdge && sandEdge.toBreak.length===2,'top-down falling sand dig succeeds');
  const wetT=new TerrainView({rawBlock:({x,y,z})=>{
    if (y<=63||y>=67) return 'bedrock';
    if (x===0 && z===0 && (y===64||y===65)) return 'water';
    if (x===1 && z===0 && (y===64||y===65)) return 'dirt';
    return 'air';
  }}).cached();
  let priceCtx=null;
  const wetMoves=new NavigationMovements({terrain:wetT,spec:routeSpec(wild),blockPolicy:new BlockWritePolicy(),
    worldProfile:'local',dimension:'overworld',goal:Goals.stand(v(2)),hasTool:()=>true,
    miningCost:(_pos,ctx)=>{priceCtx=ctx;return 250;},oxygenLevel:12});
  const wetDig=[...wetMoves.neighbors(startMove({...v(0),medium:'water'},16,0))].find(e=>e?.x===1 && e.y===64);
  assert.ok(wetDig && wetDig.toBreak.length>=1);
  assert.equal(priceCtx?.submerged,true);
  assert.equal(priceCtx?.grounded,false);
});

test('findDrowningBreachCandidates and hazard threshold at ox<=10 when trapped underwater',()=>{
  const w=new World({length:3,width:3,ceiling:69,start:v(1.5,64,1.5)});
  for (let x=0;x<3;x++) for (let z=0;z<3;z++) {
    w.put(v(x,64,z),'water'); w.put(v(x,65,z),'water');
    w.put(v(x,66,z),(x===0 && z===0)?'lava':'stone');
    w.put(v(x,67,z),'air');
  }
  const cands=findDrowningBreachCandidates(w.terrain,v(1.5,64,1.5));
  assert.ok(cands.some(c=>c.kind==='ceiling' && c.x===1 && c.y===66 && c.z===1));
  assert.ok(!cands.some(c=>c.x===0 && c.z===1),'block adjacent to lava at (0,66,0) must be excluded');
  w.bot.oxygenLevel=10;
  const loco=new Locomotion({t:w.terrain,bot:w.bot,pose:()=>w.bot.entity.position,now:()=>0,ctx:w.ctx,spec:routeSpec(wild),entities:()=>new EntityIndex()});
  assert.equal(loco.hazard(),'drowning');
  w.put(v(2,65,1),'air');
  assert.equal(loco.hazard(),null);
  w.bot.oxygenLevel=1;
  assert.equal(loco.hazard(),'drowning');
});

test('scaffolding descent holds sneak and open-climb stairs skip forced sneak',async()=>{
  const wScaf=new World({length:2,ceiling:70,start:v(.5,65,.5)});
  wScaf.put(v(0,64,0),'scaffolding');
  wScaf.put(v(0,65,0),'scaffolding');
  wScaf.put(v(1,65,0),'bedrock');
  const origSleep=wScaf.sleep.bind(wScaf);
  wScaf.host.sleep=async ms=>{
    await origSleep(ms);
    wScaf.inPhysics=true;
    if (wScaf.controls.sneak && wScaf.bot.entity.position.y>64) {
      wScaf.bot.entity.position=v(.5,Math.max(64,wScaf.bot.entity.position.y-.5),.5);
    }
    if (wScaf.bot.entity.position.y<=64.01) wScaf.bot.entity.onGround=true;
    wScaf.inPhysics=false;
  };
  reached(await wScaf.go(v(0,64,0),safe));
  assert.ok(wScaf.inputs.some(([,k,b])=>k==='sneak' && b),'scaffolding descent holds sneak');

  const wStair=new World({length:5,ceiling:72});
  wStair.bot.food=20;
  wStair.put(v(1,64,0),'stone');
  wStair.put(v(2,64,0),'stone'); wStair.put(v(2,65,0),'stone');
  wStair.put(v(3,64,0),'stone'); wStair.put(v(3,65,0),'stone'); wStair.put(v(3,66,0),'stone');
  reached(await wStair.go(v(3,67,0),safe));
  assert.ok(!wStair.inputs.some(([,k,b])=>k==='back' && b),'open-climb continuous stairs never brake mid-air');
});

test('dispatched flag, dry interrupted confirmed, fast retreat, and scoped directed entrance failures',async()=>{
  const wDry=new World({length:5});
  const probed=await wDry.engine.probe(Goals.stand(v(3)),safe,wDry.ctx);
  assert.equal(probed.dispatched,false);
  const done=await wDry.go(v(3),safe);
  reached(done);
  assert.equal(done.dispatched,true);

  const wAbort=new World({length:10});
  const ac=new AbortController();
  let ticks=0;
  wAbort.onTick=()=>{ if (++ticks===3) ac.abort(); };
  const abRes=await wAbort.engine.run(Goals.stand(v(8)),safe,{...wAbort.ctx,signal:ac.signal});
  assert.equal(abRes.reached,false);
  assert.equal(abRes.reason,'interrupted');
  assert.equal(abRes.effects,'confirmed');
  assert.equal(abRes.dispatched,true);

  const wRetreat=new World({length:8,start:v(.85,64,.5)});
  const threat={position:v(0,64,.5)};
  const retRes=await wRetreat.engine.run(Goals.retreatFrom(()=>threat,4),safe,wRetreat.ctx);
  reached(retRes);
  assert.ok(wRetreat.ms<1500,'retreat should not stall in 1500ms recenter');

  const wChunk=new World({length:6});
  wChunk.onTick=()=>{
    if (wChunk.ms===50) wChunk.bot.emit('chunkColumnLoad',v(320,0,320));
  };
  const chRes=await wChunk.go(v(4),safe);
  reached(chRes);
  assert.equal(chRes.timing.searches,1,'distant chunkColumnLoad must not trigger replan');

  const mem=new TripMemory();
  const wet={...v(0),medium:'water'}, bank={...v(1),medium:'ground'};
  mem.remember(wet,bank,'world1',undefined,'hill');
  assert.equal(mem.has(wet,bank,'world1','hill'),true);
  assert.equal(mem.has(bank,wet,'world1','hill'),false);
  assert.equal(mem.has(wet,bank,'world1','rescue'),false);
  assert.equal(mem.has(wet,bank,'world2','hill'),false);
});

test('repro 1 | stance() carries medium for ground, water, and climbable without altering enumerable keys',async()=>{
  const dry=new World({length:3});
  const dryEx=new Executor(dry.host,routeSpec(safe),dry.ctx,{});
  const drySt=dryEx.stance();
  assert.deepEqual(drySt,{x:0,y:64,z:0});
  assert.equal(drySt.medium,'ground');

  const wet=new World({start:v(.5,65.08,.5)});
  wet.put(v(0,64,0),'water'); wet.bot.entity.onGround=false;
  const wetEx=new Executor(wet.host,routeSpec(safe),wet.ctx,{});
  const wetSt=wetEx.stance();
  assert.deepEqual(wetSt,{x:0,y:64,z:0});
  assert.equal(wetSt.medium,'water');

  const climb=new World({length:3,ceiling:70,start:v(1.5,65,.5)});
  climb.put(v(1,64,0),'ladder'); climb.put(v(1,65,0),'ladder');
  climb.bot.entity.onGround=false;
  const climbEx=new Executor(climb.host,routeSpec(safe),climb.ctx,{});
  const climbSt=climbEx.stance();
  assert.deepEqual(climbSt,{x:1,y:65,z:0});
  assert.equal(climbSt.medium,'climb');

  // Executor.step with clearBefore:false across water -> water must NOT clear controls due to undefined from.medium
  const pool=new World({length:4,start:v(.5,64.2,.5)});
  for (let x=0;x<4;x++) for (let y=62;y<=64;y++) pool.put(v(x,y,0),'water');
  pool.bot.entity.onGround=false;
  const poolEx=new Executor(pool.host,routeSpec(safe),pool.ctx,{});
  let clears=0;
  const origClear=poolEx.clear.bind(poolEx);
  poolEx.clear=()=>{ clears++; origClear(); };
  await poolEx.step({x:1,y:64,z:0,motion:'swim_horiz',medium:'water',toUse:[],toBreak:[],toPlace:[]},
    poolEx.stance(),undefined,()=>{},{clearBefore:false,clearAfter:false});
  assert.equal(clears,0,'water -> water step with clearBefore:false must not trigger clear()');
});

test('repro 2 | escape(drowning) exits onto dry shore instead of stopping mid-pool and returns false if no stable exit exists',async()=>{
  // 1. Open-top pool with reachable dry shore bank: must walk onto dry shore, not stop at mid-pool water surface.
  const shoreW=new World({length:5,width:1,ceiling:72,start:v(.5,61,.5)});
  for (let x=0;x<=2;x++) for (let y=60;y<=64;y++) shoreW.put(v(x,y,0),'water');
  shoreW.bot.oxygenLevel=8;
  const ex=new Executor(shoreW.host,routeSpec(safe),shoreW.ctx,{});
  const ok=await ex.motion.escape('drowning');
  assert.equal(ok,true);
  assert.equal(shoreW.bot.entity.isInWater,false,'must exit water onto dry shore');
  assert.equal(shoreW.bot.entity.onGround,true,'must settle on dry ground');
  assert.ok(shoreW.bot.entity.position.x>=3,'must reach dry shore x>=3');

  // 2. Deep enclosed pool with breathable air pocket above water but NO dry shore: must ascend to breathable air yet NOT report true over sinkable deep water.
  const deepW=new World({length:3,width:3,ceiling:70,start:v(1.5,61,1.5)});
  for (let x=0;x<3;x++) for (let z=0;z<3;z++) {
    for (let y=60;y<=64;y++) deepW.put(v(x,y,z),'water');
    for (let y=65;y<=66;y++) if (x!==1 || z!==1) deepW.put(v(x,y,z),'bedrock');
  }
  deepW.bot.oxygenLevel=6;
  const deepEx=new Executor(deepW.host,routeSpec(safe),deepW.ctx,{});
  const deepOk=await deepEx.motion.escape('drowning');
  assert.equal(deepW.terrain.breathable(deepW.bot.entity.position.offset(0,1.62,0)),true);
  assert.equal(deepOk,false,'must not declare stable drowning exit when releasing jump in deep water sinks');
});

test('repro 3 | stepJump overshoot braking keeps forward heading so back accelerates toward aim instead of off the ledge',async()=>{
  const w=new World({length:4,width:1,ceiling:72,start:v(2.05,65,.5)});
  w.put(v(1,64,0),'stone');
  w.put(v(2,64,0),'stone');
  w.inPhysics=true;
  w.bot.entity.yaw=-Math.PI/2; // facing +X
  w.bot.entity.velocity=v(.05,0,0);
  w.inPhysics=false;
  const ex=new Executor(w.host,routeSpec(safe),w.ctx,{});
  const backYaws=[];
  w.onTick=()=>{ if (w.controls.back) backYaws.push(w.bot.entity.yaw); };
  const reason=await ex.motion.stepJump(v(0,64,0),v(1,65,0),{stop:true});
  assert.equal(reason,null);
  assert.ok(backYaws.length>0 && backYaws.every(y=>Math.sin(-y)>0),'must keep +X heading while pressing back');
  assert.equal(key(ex.stance()),'1,65,0');
});

test('repro 4 | aquatic travel velocity lead clamps without spinning behind p, and directAim pickup avoids tiny 0.02 stopXz spin',async()=>{
  const w=new World({length:5,width:1,ceiling:70,start:v(1.42,64,.5)});
  for (let x=0;x<5;x++) for (let y=62;y<=64;y++) w.put(v(x,y,0),'water');
  w.bot.entity.onGround=false;
  w.inPhysics=true;
  w.bot.entity.yaw=-Math.PI/2; // facing +X toward aim 1.5
  w.bot.entity.velocity=v(.12,0,0);
  w.inPhysics=false;
  const ex=new Executor(w.host,routeSpec(safe),w.ctx,{});
  const yaws=[];
  const origLook=w.bot.lookAt;
  w.bot.lookAt=pt=>{ origLook(pt); yaws.push(w.bot.entity.yaw); };
  const ok=await ex.motion.travel({x:1,y:64,z:0,motion:'swim_horiz',medium:'water',stopXz:.08},v(0,64,0));
  assert.equal(ok,true);
  assert.ok(yaws.every(y=>Math.sin(-y)>0),'aquatic travel must never flip yaw behind p when velocity lead exceeds d');

  // directAim pickup inside same cell must settle smoothly without spinning on 0.02 stopXz
  const pw=new World({length:4,width:1,start:v(.5,64,.5)});
  const item={position:v(2.1,64,.5)};
  const r=await pw.engine.run(Goals.pickup(()=>item),safe,pw.ctx);
  reached(r);
  assert.ok(pw.ms<=1000,`pickup took too long (${pw.ms}ms)`);
});

test('repro 5a | excludedCells stops A<->B atPose oscillation and clears on terrain changeSeq',async()=>{
  const w=new World({length:5,width:1,ceiling:67,start:v(.5,64,.5)});
  let blockFixed=false;
  const goal={
    kind:'point',
    isEnd:p=>p.y===64 && (p.x===1 || p.x===2),
    atPose:()=>blockFixed,
    heuristic:p=>p.x<1?1-p.x:p.x>2?p.x-2:0,
    lowerBound:p=>p.x<1?1-p.x:p.x>2?p.x-2:0,
  };
  const stuckRes=await w.engine.run(goal,safe,w.ctx);
  assert.equal(stuckRes.reached,false);
  assert.ok(stuckRes.timing.searches<=4,`must stop A<->B bounce early, saw ${stuckRes.timing.searches} searches`);

  // Clearing on terrain changeSeq allows retrying cell A once fixed
  const w2=new World({length:5,width:1,ceiling:67,start:v(.5,64,.5)});
  let phase=0;
  const goal2={
    kind:'point',
    isEnd:p=>p.y===64 && (p.x===1 || p.x===2),
    atPose:e=>phase>=1 && Math.floor(e.position.x)===1,
    heuristic:p=>p.x<1?1-p.x:p.x>2?p.x-2:0,
    lowerBound:p=>p.x<1?1-p.x:p.x>2?p.x-2:0,
  };
  let triggered=false;
  w2.onTick=()=>{
    if (!triggered && w2.bot.entity.position.x>=2.2) {
      triggered=true;
      phase=1;
      w2.put(v(4,64,0),'stone');
      w2.receipt(v(4,64,0));
    }
  };
  const retryRes=await w2.engine.run(goal2,safe,w2.ctx);
  assert.equal(retryRes.reached,true);
  assert.equal(Math.floor(retryRes.pos.x),1);
});

test('repro 5c | a swim prefix cannot reverse a tried exit without a checked new branch',async t=>{
  const pw=new World({length:8,width:3,ceiling:67,start:v(3.5,64,1.5)});
  for (let y=64;y<=66;y++) pw.put(v(5,y,1),'bedrock');
  for (const x of [2,3]) pw.put(v(x,64,1),'water');
  let planIdx=0;
  const startXs=[];
  const origPlan=TripPlanner.prototype.plan;
  const spy=t.mock.method(TripPlanner.prototype,'plan',async function(st,mv,gl,opts){
    startXs.push(st.x);
    planIdx++;
    if (planIdx===1 && st.x===3) {
      return {kind:'prefix',path:[{from:st,x:2,y:64,z:1,motion:'swim_horiz',medium:'water',toBreak:[],toPlace:[],toUse:[]}],
        progressWitness:{kind:'water_oxygen'},stage:'unified',edits:{broken:0,placed:0,opened:0},hasEdits:false,dry:false,goalReached:false};
    }
    if (planIdx===2 && st.x===2) {
      return {kind:'prefix',path:[{from:st,x:3,y:64,z:1,motion:'swim_horiz',medium:'water',toBreak:[],toPlace:[],toUse:[]}],
        progressWitness:{kind:'water_oxygen'},stage:'unified',edits:{broken:0,placed:0,opened:0},hasEdits:false,dry:false,goalReached:false};
    }
    return origPlan.call(this,st,mv,gl,opts);
  });
  await pw.engine.run(Goals.stand(v(7,64,1)),safe,pw.ctx);
  spy.mock.restore();
  assert.equal(startXs.filter(x=>x===3).length,1,'an unproved return along the same edge would circle back to x=3');
});

test('repro 5d | followGround takeContinuation splices across gentle ~1.0rad turns and does not lock tailCommitted prematurely',async()=>{
  const gw=new World({length:8,width:6,ceiling:68,start:v(.5,64,.5)});
  gw.bot.food=20;
  const gx=new Executor(gw.host,routeSpec(safe),gw.ctx,{});
  const gentleChain=[v(1,64,0),v(2,64,0),v(3,64,0)];
  const gentleNext={x:4,y:64,z:1,aim:v(4.2,64,1.65)};
  let splicedGentle=false;
  const rGentle=await gx.motion.followGround(gentleChain,gx.stance(),{
    takeContinuation:(tail,joins)=>{
      if (!splicedGentle && gw.bot.entity.position.x>3.1 && joins(gentleNext)) {
        splicedGentle=true;
        return [gentleNext];
      }
      return null;
    },
  });
  assert.deepEqual(rGentle,{reached:true});
  assert.equal(splicedGentle,true,'must splice gentle ~1.0rad turn when groundCorridor is clear even inside braking zone');
});

test('treadSurface restores air and drowning danger tracks eye submersion, not wet feet',async()=>{
  // 1. Shoreless 3x3 deep water well: bot starts deep at ox=6 and recovers oxygen via real physics ticks
  const well=new World({length:3,width:3,ceiling:72,start:v(1.5,61.5,1.5)});
  for (let x=0;x<3;x++) for (let z=0;z<3;z++) for (let y=55;y<=64;y++) well.put(v(x,y,z),'water');
  well.bot.oxygenLevel=6;
  well.onTick=()=>{
    if (well.terrain.breathable(well.bot.entity.position.offset(0,1.62,0))) {
      well.bot.oxygenLevel=Math.min(20,well.bot.oxygenLevel+1);
    }
  };
  const wellEx=new Executor(well.host,routeSpec(safe),well.ctx,{});
  const wellRes=await wellEx.motion.treadSurface(well.ms+6000);
  assert.deepEqual(wellRes,{recovered:true,escapedDry:false});
  assert.equal(well.bot.oxygenLevel,20);
  assert.equal(well.terrain.breathable(well.bot.entity.position.offset(0,1.62,0)),true);
  assert.ok(well.bot.entity.velocity.y>=-0.02);
  assert.equal(well.controls.jump,false,'treadSurface must release jump on exit');

  // 2. Fallback breathableTicks >= 15 when oxygenLevel is non-finite
  const noOx=new World({length:3,width:3,ceiling:72,start:v(1.5,62.0,1.5)});
  for (let x=0;x<3;x++) for (let z=0;z<3;z++) for (let y=55;y<=64;y++) noOx.put(v(x,y,z),'water');
  noOx.bot.oxygenLevel=undefined;
  const noOxEx=new Executor(noOx.host,routeSpec(safe),noOx.ctx,{});
  const noOxRes=await noOxEx.motion.treadSurface(noOx.ms+6000);
  assert.deepEqual(noOxRes,{recovered:true,escapedDry:false});
  assert.equal(noOx.terrain.breathable(noOx.bot.entity.position.offset(0,1.62,0)),true);

  // 3. Dry shore edge becomes reachable from risen float height -> steps out onto dry shore
  const shore=new World({length:5,width:1,ceiling:72,start:v(2.5,61.5,.5)});
  for (let x=0;x<=2;x++) for (let y=55;y<=64;y++) shore.put(v(x,y,0),'water');
  shore.put(v(3,64,0),'stone');
  shore.bot.oxygenLevel=8;
  const shoreEx=new Executor(shore.host,routeSpec(safe),shore.ctx,{});
  const shoreRes=await shoreEx.motion.treadSurface(shore.ms+6000);
  assert.deepEqual(shoreRes,{recovered:true,escapedDry:true});
  assert.equal(shore.bot.entity.isInWater,false);
  assert.equal(shore.bot.entity.onGround,true);
  assert.ok(shore.bot.entity.position.x>=3);

  // 4. A low meter in air is recovery; only a fresh submersion restarts danger.
  const bob=new World({length:3,width:3,ceiling:72,start:v(1.5,63.8,1.5)});
  for (let x=0;x<3;x++) for (let z=0;z<3;z++) for (let y=55;y<=64;y++) bob.put(v(x,y,z),'water');
  bob.bot.entity.onGround=false;
  const bobLoco=new Locomotion({t:bob.terrain,bot:bob.bot,source:bob});
  assert.equal(bob.terrain.breathable(bobLoco.eye()),true);
  bob.bot.oxygenLevel=6;
  assert.equal(bobLoco.hazard(),null);
  assert.equal(bobLoco.breathState(),'recovering');
  const immersed={ ...bob.bot,entity:{...bob.bot.entity,position:v(1.5,62,1.5)} };
  const immersedLoco=new Locomotion({t:bob.terrain,bot:immersed});
  assert.equal(immersedLoco.hazard({checkAir:false}),'drowning');
  bob.bot.oxygenLevel=9;
  assert.equal(bobLoco.hazard(),null);
  bob.bot.oxygenLevel=20;
  assert.equal(bobLoco.hazard(),null);

  const shallow=new World({length:3,width:3,ceiling:72,start:v(1.5,64.0,1.5)});
  for (let x=0;x<3;x++) for (let z=0;z<3;z++) shallow.put(v(x,64,z),'water');
  shallow.bot.oxygenLevel=6;
  const shallowLoco=new Locomotion({t:shallow.terrain,bot:shallow.bot,source:shallow});
  assert.equal(shallowLoco.hazard(),null,'supported shallow water must not trigger drowning when eye is breathable');
});

test('onlySatisfyingCell skips reachFace, entityBand, and radius>3 goals and recognizes water/climbable alternatives',async()=>{
  // 1. Goals.reachFace (kind:'face'): must not fire onlySatisfyingCell when valid stance is beyond +-1 gap
  const faceW=new World({length:7,width:1,ceiling:70,start:v(1.5,64,.5)});
  faceW.bot.food=20;
  faceW.put(v(2,63,0),'air');
  faceW.put(v(2,62,0),'air');
  faceW.put(v(2,61,0),'bedrock');
  faceW.put(v(5,65,0),'stone');
  const baseFace=Goals.reachFace([v(5,65,0)],'dig',faceW.terrain);
  const faceGoal={
    ...baseFace,
    liveIds:(e,p,t)=>e.position.x>=3?baseFace.liveIds(e,p,t):[],
    atPose:(e,p,t)=>e.position.x>=3 && baseFace.atPose(e,p,t),
  };
  const faceRes=await faceW.engine.run(faceGoal,safe,faceW.ctx);
  reached(faceRes);
  assert.ok(faceW.bot.entity.position.x>=3);

  // 2. Goals.entityBand (kind:'engage'): must not fire onlySatisfyingCell when valid stance is beyond +-1 gap
  const engageW=new World({length:7,width:1,ceiling:70,start:v(1.5,64,.5)});
  engageW.bot.food=20;
  engageW.put(v(2,63,0),'air');
  engageW.put(v(2,62,0),'air');
  engageW.put(v(2,61,0),'bedrock');
  const mob={position:v(4.5,64,.5),height:1.8,width:.6};
  const baseEngage=Goals.entityBand(()=>mob,engageW.terrain,{min:0,max:3.5,visible:true});
  const engageGoal={
    ...baseEngage,
    atPose:(e,p,t)=>e.position.x>=3 && baseEngage.atPose(e,p,t),
  };
  const engageRes=await engageW.engine.run(engageGoal,safe,engageW.ctx);
  reached(engageRes);
  assert.ok(engageW.bot.entity.position.x>=3);

  // 3. Wide radius point goal (radius > 3): must not short-circuit via onlySatisfyingCell when route goes below dy=-1
  const wideW=new World({length:10,width:1,ceiling:70,start:v(.5,64,.5)});
  for (let x=2;x<=5;x++) {
    wideW.put(v(x,64,0),'bedrock');
    wideW.put(v(x,65,0),'bedrock');
  }
  for (let x=1;x<=6;x++) {
    wideW.put(v(x,61,0),'bedrock');
    wideW.put(v(x,62,0),'air');
    wideW.put(v(x,63,0),'air');
  }
  wideW.put(v(7,62,0),'bedrock');
  wideW.put(v(7,63,0),'air');
  const baseWide=Goals.within(v(4.5,64,.5),4);
  const wideGoal={
    ...baseWide,
    atPose:(e,p,t)=>e.position.x>=7.5 && baseWide.atPose(e,p,t),
  };
  const wideRes=await wideW.engine.run(wideGoal,safe,wideW.ctx);
  reached(wideRes);
  assert.ok(wideW.bot.entity.position.x>=7.5);

  // 4. radius <= 3 point goal counts deep water and climbable cells as valid alternatives
  const waterAltW=new World({length:3,width:1,ceiling:70,start:v(.5,64,.5)});
  for (let y=61;y<=64;y++) waterAltW.put(v(1,y,0),'water');
  waterAltW.put(v(2,64,0),'bedrock'); waterAltW.put(v(2,65,0),'bedrock');
  const baseWaterAlt=Goals.within(v(1.2,64.5,.5),1);
  const waterAltRes=await waterAltW.engine.run({
    ...baseWaterAlt,
    atPose:(e,p,t)=>e.position.x>=1.1 && baseWaterAlt.atPose(e,p,t),
  },safe,waterAltW.ctx);
  reached(waterAltRes);
  assert.ok(waterAltW.bot.entity.position.x>=1.1);

  const climbAltW=new World({length:3,width:1,ceiling:70,start:v(.5,64,.5)});
  climbAltW.put(v(1,62,0),'bedrock');
  climbAltW.put(v(1,63,0),'ladder');
  climbAltW.put(v(1,64,0),'ladder');
  climbAltW.put(v(2,64,0),'bedrock'); climbAltW.put(v(2,65,0),'bedrock');
  const baseClimbAlt=Goals.within(v(1.2,64.5,.5),1);
  const climbAltRes=await climbAltW.engine.run({
    ...baseClimbAlt,
    atPose:(e,p,t)=>e.position.x>=1.1 && baseClimbAlt.atPose(e,p,t),
  },safe,climbAltW.ctx);
  reached(climbAltRes);
  assert.ok(climbAltW.bot.entity.position.x>=1.1);
});

test('Locomotion.stance aligns ground-base climbable medium to ground when !onGround',async()=>{
  const w=new World({length:3,ceiling:70,start:v(1.5,64.02,.5)});
  w.put(v(1,64,0),'ladder');
  w.put(v(1,65,0),'ladder');
  w.bot.entity.onGround=false;
  const ex=new Executor(w.host,routeSpec(safe),w.ctx,{});
  const st=ex.stance();
  assert.deepEqual(st,{x:1,y:64,z:0});
  assert.equal(st.medium,'ground');
  assert.equal(new StanceGraph(w.terrain).identify(st).medium,'ground');

  w.inPhysics=true;
  w.bot.entity.position=v(1.5,65.0,.5);
  w.inPhysics=false;
  const upper=ex.stance();
  assert.deepEqual(upper,{x:1,y:65,z:0});
  assert.equal(upper.medium,'climb');
});

test('R2F-A repro (Task 4): onlySatisfyingCell scans dy up to ceil(radius)+1 and floored fractional st.y',async()=>{
  const w=new World({length:5,width:2,ceiling:72,start:v(.5,64,.5)});
  w.bot.food=20;
  for (let y=64;y<=66;y++) { w.put(v(0,y,1),'bedrock'); w.put(v(1,y,1),'bedrock'); }
  w.put(v(1,63,0),'air');
  w.put(v(2,63,0),'air');
  w.put(v(2,64,0),'air');
  w.put(v(2,65,0),'bedrock');
  w.put(v(3,63,0),'air');
  w.put(v(2,64,1),'bedrock'); w.put(v(2,65,1),'bedrock');
  w.put(v(3,64,1),'bedrock'); w.put(v(3,65,1),'bedrock');
  w.put(v(4,64,1),'bedrock');

  const base=Goals.within(v(.5,66.2,.5),2.5);
  const res=await w.engine.run({
    ...base,
    atPose:(e,p,t)=>e.position.y>=66 && base.atPose(e,p,t),
  },safe,w.ctx);
  reached(res);
  assert.ok(w.bot.entity.position.y>=66);
});

test('R3F-B repro (Task 3): goal-centered onlySatisfyingCell scan finds opposite-rim slab stance 6m away at y=64.5',async()=>{
  const w=new World({length:5,width:1,ceiling:70,start:v(-2.5,64.5,.5)});
  w.bot.food=20;
  for (let x=-3;x<=3;x++) {
    w.put(v(x,64,0),'stone_slab',{type:'bottom'});
    w.put(v(x,65,0),'air');
    w.put(v(x,66,0),'air');
  }

  const base=Goals.within(v(.5,64.5,.5),3);
  const isEnd=(p,t)=>base.isEnd(p,t) && (p.x===-3 || p.x===3);
  const res=await w.engine.run({
    ...base,
    isEnd,
    discreteTest:isEnd,
    atPose:(e,p,t)=>e.position.x>=3 && base.atPose(e,p,t),
  },safe,w.ctx);
  reached(res);
  assert.ok(w.bot.entity.position.x>=3 && w.bot.entity.position.x<4);
  assert.ok(Math.abs(w.bot.entity.position.y-64.5)<1e-3);
});

test('W3-N RED/GREEN | pickup parkour & wilderness, retreat knockback settle, continuous water leg, nav-vs-write fence split, and round_limit',async t=>{
  // 1. pickup respects allowParkour and explicit wilderness while keeping safe strictly 0-edit
  const pw=new World({length:8,width:1,ceiling:70,start:v(1.5,64,.5)});
  pw.bot.food=20;
  for (let y=60;y<=63;y++) pw.put(v(3,y,0),'air');
  pw.put(v(3,59,0),'bedrock');
  const drop={position:v(5.5,64,.5),isValid:true};
  const pRes=await pw.engine.run(Goals.pickup(()=>drop),{mode:'safe',allowParkour:true},pw.ctx);
  reached(pRes);
  assert.ok(pw.bot.entity.position.x>=3.5,'pickup must allow parkour across gap when enabled');

  const wildDropW=new World({length:5,width:1,ceiling:66,start:v(.5,64,.5)});
  wildDropW.put(v(1,64,0),'oak_leaves'); wildDropW.put(v(1,65,0),'oak_leaves');
  const wildDropRes=await wildDropW.engine.run(Goals.pickup(()=>({position:v(3.5,64,.5),isValid:true})),{mode:'wilderness',maxBreak:4},wildDropW.ctx);
  reached(wildDropRes);
  assert.ok(wildDropRes.edits.broken>=1,'explicit wilderness mode on pickup must allow breaking obstacles');

  const safeDoorW=new World({length:5,width:1,ceiling:66,start:v(.5,64,.5)});
  safeDoorW.put(v(1,64,0),'oak_door',{half:'lower',facing:'west',open:false});
  safeDoorW.put(v(1,65,0),'oak_door',{half:'upper',facing:'west',open:false});
  const safeDoorRes=await safeDoorW.engine.run(Goals.pickup(()=>({position:v(3.5,64,.5),isValid:true})),{mode:'safe',maxBreak:4,allowOpenDoors:true},safeDoorW.ctx);
  assert.equal(safeDoorRes.reached,false,'safe pickup must keep maxBreak:0, maxPlace:0, allowOpenDoors:false');
  assert.equal(safeDoorW.writes.length,0);

  // 2. retreat knockback settle up to ~12 ticks (~600ms) instead of failing after 4 ticks
  const kbW=new World({length:8,width:1,ceiling:72,start:v(1.5,64.4,.5)});
  kbW.inPhysics=true;
  kbW.bot.entity.onGround=false;
  kbW.bot.entity.velocity=v(0,.35,0);
  kbW.inPhysics=false;
  const kbThreat={position:v(0,64,.5)};
  const kbRes=await kbW.engine.run(Goals.retreatFrom(()=>kbThreat,5),safe,kbW.ctx);
  reached(kbRes);

  // 3. Continuous water leg swims smoothly without clearing every cell and detects mid-swim block change
  const swimW=new World({length:10,width:1,ceiling:72,start:v(.5,64,.5)});
  for (let x=0;x<10;x++) for (let y=61;y<=64;y++) swimW.put(v(x,y,0),'water');
  swimW.bot.entity.onGround=false;
  let clearCount=0;
  const origClear=swimW.bot.clearControlStates;
  swimW.bot.clearControlStates=()=>{ clearCount++; origClear(); };
  const swimRes=await swimW.go(v(8,64,0),safe);
  reached(swimRes);
  assert.ok(clearCount<=4,`continuous water leg should not clear keys at every block, saw ${clearCount} clears`);

  // 4. Underwater dig execution parity with quoteDig when water is above
  const uwW=new World({length:4,width:1,ceiling:70,start:v(.5,64,.5)});
  for (let x=0;x<4;x++) for (let y=62;y<=65;y++) uwW.put(v(x,y,0),'water');
  uwW.put(v(1,63,0),'stone'); uwW.put(v(1,64,0),'dirt'); uwW.put(v(1,66,0),'bedrock');
  uwW.bot.entity.onGround=false;
  uwW.bot.oxygenLevel=20;
  uwW.host.miningCost=()=>200;
  uwW.host.hasTool=()=>true;
  const uwRes=await uwW.go(v(2,64,0),wild);
  reached(uwRes);
  assert.ok(uwRes.edits.broken>=1,'underwater dig with water above must plan and execute cleanly');

  // 5. Navigation geometry blockers separated from write-lock fences in NavigationEngine
  const splitW=new World({length:5,ceiling:66});
  const baseTv=splitW.terrain;
  const writeOnly=new Set(['1,64,0']);
  splitW.host.terrain=new TerrainView(splitW.bot,data,{
    isNavBlocked:()=>false,
    isWriteFenced:k=>writeOnly.has(k),
  });
  const splitSafeRes=await splitW.engine.run(Goals.stand(v(3,64,0)),safe,splitW.ctx);
  reached(splitSafeRes);
  assert.ok(baseTv);

  // Also active write lock on PlacementVerifier (without geometry uncertainty) must not block safe walks
  const lockW=new World({length:5,ceiling:66});
  const lockHandle=lockW.verifier.reserveExternalWrite({epoch:1,pos:v(1,64,0),keys:['1,64,0']});
  assert.equal(lockW.verifier.isWriteLocked('1,64,0'),true);
  assert.equal(lockW.verifier.isGeometryUncertain('1,64,0'),false);
  const lockRes=await lockW.go(v(3,64,0),safe);
  lockW.verifier.releaseExternalWrite(lockHandle);
  reached(lockRes);

  // 6. Early-stop zero-progress identical rounds with subCause='round_limit' (and never 'changed' as subCause)
  const loopW=new World({length:5,ceiling:66});
  let planRuns=0;
  const spy=t.mock.method(TripPlanner.prototype,'plan',async function(st){
    planRuns++;
    return {kind:'prefix',path:[{from:st,x:1,y:64,z:0,motion:'walk',medium:'ground',toBreak:[],toPlace:[],toUse:[]}],
      progressWitness:{kind:'loaded_entrance'},stage:'unified',edits:{broken:0,placed:0,opened:0},hasEdits:false,dry:true,goalReached:false};
  });
  const origExec=Executor.prototype.step;
  const followSpy=t.mock.method(Locomotion.prototype,'followGround',async ()=>({reason:'correction',index:0}));
  const loopRes=await loopW.go(v(4,64,0),safe);
  spy.mock.restore();
  followSpy.mock.restore();
  assert.ok(origExec);
  assert.equal(loopRes.reached,false);
  assert.equal(loopRes.reason,'search_budget');
  assert.equal(loopRes.diagnosis.subCause,'round_limit');
  assert.notEqual(loopRes.diagnosis.subCause,'changed');
  assert.ok(planRuns<=6,`zero-progress identical rounds must early-stop instead of 64 rounds, got ${planRuns}`);

  // 7. trip_deadline populates diagnosis.subCause accurately
  let fakeNow=0;
  const deadW=new World({length:10,ceiling:66});
  deadW.host.now=()=>fakeNow;
  const deadSpy=t.mock.method(TripPlanner.prototype,'plan',async function(){
    fakeNow=100;
    return {kind:'failure',reason:'search_budget',subCause:'trip_deadline',stage:'unified',offered:5,admitted:4,evicted:0,expanded:3};
  });
  const deadRes=await deadW.engine.run(Goals.stand(v(8)),safe,{...deadW.ctx,timeoutMs:50});
  deadSpy.mock.restore();
  assert.equal(deadRes.reason,'search_budget');
  assert.equal(deadRes.diagnosis.subCause,'trip_deadline');
  assert.equal(deadRes.diagnosis.offered,5);
});

test('Batch2 cleanup: followWater lookahead breaks cleanly onto clear water prefix instead of returning blocked_entity',async()=>{
  const w=new World({length:5,width:3,ceiling:72,start:v(.5,64,.5)});
  for (let x=0;x<=4;x++) {
    w.put(v(x,63,0),'stone');
    w.put(v(x,64,0),'water');
    w.put(v(x,65,0),'air');
  }
  w.bot.entities[99]={id:99,type:'mob',name:'zombie',position:v(3.5,64,.5),width:.6,height:1.8,isValid:true};
  const ex=new Executor({...w.host,memory:w.engine.memory},routeSpec({mode:'safe'}),{...w.ctx,dimension:'overworld'},{});
  const edges=[
    {x:1,y:64,z:0,medium:'water',motion:'swim_horiz'},
    {x:2,y:64,z:0,medium:'water',motion:'swim_horiz'},
    {x:3,y:64,z:0,medium:'water',motion:'swim_horiz'},
  ];
  const res=await ex.followWater(edges,v(0,64,0));
  assert.equal(res.reason,'blocked_entity');
  assert.equal(res.index,2,'must advance past edges[0..1] before stopping at entity-blocked edges[2]');
});



test('Worker B: airborne notSent on a later pillar settles and preserves the first placement',async()=>{
  const w=new World({length:1,width:2,material:2}), prepare=w.preparePlacement.bind(w);
  let jumps=0;
  w.preparePlacement=async(packet,ctx)=>{
    if (++jumps===1) return prepare(packet,ctx);
    w.bot.setControlState('jump',true);
    await w.sleep(50);
    throw Object.assign(new Error('unhittable airborne face'),{code:'OUT_OF_REACH',details:{dispatch:'notSent'}});
  };
  const r=await w.go(v(0,66),{mode:'wilderness',maxBreak:0,maxPlace:2,allowBridge:false});
  assert.equal(r.reached,false);
  assert.equal(r.effects,'partial');
  assert.equal(r.edits.placed,1);
  assert.equal(r.dispatched,true);
  assert.equal(w.writes.length,1);
  assert.equal(w.bot.entity.onGround,true);
  assert.ok(!Object.values(w.controls).some(Boolean));
  assert.ok(w.engine.memory.edges.size>0);
});

test('Worker B: a supported off-center arrival does not recenter toward a ledge',async()=>{
  const w=new World({length:5,width:1,ceiling:68,start:v(1.98,65,.5)});
  for (let x=2;x<=4;x++) w.put(v(x,64,0),'stone');
  assert.equal(new Executor(w.host,routeSpec(safe),w.ctx,{}).stance().recenter,true);
  reached(await w.engine.run(Goals.within(v(1.98,65,.5),.15),safe,w.ctx));
  assert.equal(w.inputs.some(([,k,on])=>k==='sneak' && on || k==='forward' && on),false);
});

test('a forced correction during direct aim permits planned movement from the unchanged stance',async t=>{
  const w=new World({length:6}), drop={position:v(2.8,64,.5),isValid:true};
  const follow=Locomotion.prototype.followGround;
  let corrected=false;
  t.mock.method(Locomotion.prototype,'followGround',async function(edges,from,opts) {
    if (opts.direct && !corrected) {
      corrected=true;
      w.bot.emit('forcedMove');
      return {reason:'correction',index:0};
    }
    return follow.call(this,edges,from,opts);
  });
  const res=await w.engine.run(Goals.pickup(()=>drop),safe,w.ctx);
  assert.equal(corrected,true);
  reached(res);
  assert.ok(res.timing.searches>0,'the correction must reach the planner instead of round_limit');
});

test('retreat ignores grounded gravity velocity and stops an airborne no-progress settle after two ticks',async()=>{
  for (const onGround of [true,false]) {
    const w=new World({length:5});
    w.put(v(0,63),'air');
    w.freeze=true;
    w.inPhysics=true;
    w.bot.entity.onGround=onGround;
    w.bot.entity.velocity=v(0,onGround?-.0784:0,0);
    w.inPhysics=false;
    const threat={position:v(0,64,-1)};
    const res=await w.engine.run(Goals.retreatFrom(()=>threat,4),safe,w.ctx);
    assert.equal(res.diagnosis.code,'start_unsettled');
    assert.equal(w.ms,onGround?0:100);
  }
});

const groundedEdge=(from,x,y=64)=>({
  x,y,z:0,from,medium:'ground',motion:y>from.y?'jump':'walk',toBreak:[],toPlace:[],toUse:[],
});
const setObservedPose=(w,p,velocity=v(0,0,0))=>{
  w.inPhysics=true;
  w.bot.entity.position=p;
  w.bot.entity.velocity=velocity;
  w.inPhysics=false;
};

test('landed off-center steps recenter before the next edge; a failed recenter does not mark the exit',async t=>{
  for (const fails of [false,true]) {
    const w=new World({length:5});
    w.put(v(2),'stone');w.put(v(3),'stone');
    const path=[];
    const plan=t.mock.method(TripPlanner.prototype,'plan',async start=>{
      path.push({...groundedEdge(start,2,65),ice:true});
      path.push({...groundedEdge(path[0],3,65),ice:true});
      return {kind:'goal',stage:'unified',path};
    });
    const step=t.mock.method(Executor.prototype,'step',async edge=>{
      if (edge.x===2) setObservedPose(w,v(1.98,65,.5),v(.065,0,0));
      else setObservedPose(w,v(3.5,65,.5));
    });
    const recenter=t.mock.method(Locomotion.prototype,'recenter',async st=>{
      assert.equal(st.x,2);
      if (fails) return false;
      setObservedPose(w,v(2.5,65,.5));
      return true;
    });
    const res=await w.go(v(3,65),safe);
    if (fails) assert.equal(res.diagnosis.code,'start_unsettled');
    else reached(res);
    assert.equal(w.engine.memory.edges.size,0);
    assert.equal(recenter.mock.callCount(),fails?2:1);
    assert.equal(step.mock.callCount(),fails?1:2);
    plan.mock.restore();step.mock.restore();recenter.mock.restore();
  }
});

test('recenter failure before the first edge leaves the directed exit available',async t=>{
  const w=new World({length:5,start:v(1.98,65,.5)});
  w.put(v(2),'stone');w.put(v(3),'stone');
  t.mock.method(TripPlanner.prototype,'plan',async start=>({
    kind:'goal',stage:'unified',path:[{...groundedEdge(start,3,65),ice:true}],
  }));
  const recenter=t.mock.method(Locomotion.prototype,'recenter',async()=>false);
  assert.equal((await w.go(v(3,65),safe)).diagnosis.code,'start_unsettled');
  assert.equal(recenter.mock.callCount(),2);
  assert.equal(w.engine.memory.edges.size,0);
});

test('each corrected edge gets its own replan without blacklisting the next exit',async t=>{
  const w=new World({length:5}), attempts=new Map();
  t.mock.method(TripPlanner.prototype,'plan',async start=>{
    const path=[];
    for (let x=start.x+1;x<=2;x++) path.push({...groundedEdge(path.at(-1)??start,x),ice:true});
    return {kind:'goal',stage:'unified',path};
  });
  t.mock.method(Executor.prototype,'step',async function(edge) {
    const tries=(attempts.get(edge.x)??0)+1;
    attempts.set(edge.x,tries);
    if (tries===1) {
      w.bot.emit('forcedMove');
      throw Object.assign(new Error('server corrected pose'),{reason:'correction'});
    }
    setObservedPose(w,v(edge.x+.5,edge.y,.5));
  });
  reached(await w.go(v(2),safe));
  assert.deepEqual([...attempts],[[1,2],[2,2]]);
  assert.equal(w.engine.memory.edges.size,0);
});

test('unexpected suffix join errors propagate instead of looking like a rejected splice',async t=>{
  const w=new World({length:5}), boom=new Error('join invariant broken');
  t.mock.method(TripPlanner.prototype,'plan',async start=>({
    kind:start.x===0?'prefix':'goal',stage:'unified',path:[groundedEdge(start,start.x+1)],
    progressWitness:{kind:'proven_route'},
  }));
  t.mock.method(Locomotion.prototype,'followGround',async function(edges,from,{takeContinuation}) {
    await new Promise(resolve=>setImmediate(resolve));
    takeContinuation(edges.at(-1),()=>{throw boom;});
    throw new Error('expected the join check to throw');
  });
  await assert.rejects(w.go(v(2),safe),err=>err===boom);
});
