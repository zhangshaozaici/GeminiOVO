import test from 'node:test';
import assert from 'node:assert/strict';
import * as BodyIndex from '../../dist/body/index.js';
import { BodyPort as IndexBodyPort,GoalSet,scanAround,ReflexScheduler } from '../../dist/body/index.js';
import { cell } from '../../dist/body/navigation/terrain.js';
import * as BodyPortMod from '../../dist/body/body-port.js';
import { BodyPort } from '../../dist/body/body-port.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { ContractError } from '../../dist/contracts/index.js';
import { TripPlanner } from '../../dist/body/navigation/planner.js';
import { Goals } from '../../dist/body/navigation/goals.js';

const sameCell=(a,b)=>a && b && Math.floor(a.x)===Math.floor(b.x) && Math.floor(a.y)===Math.floor(b.y) && Math.floor(a.z)===Math.floor(b.z);

test('body entry points share BodyPort and exclude FakeBodyAdapter from production barrels',()=>{
  assert.equal(IndexBodyPort,BodyPort);
  assert.equal('FakeBodyAdapter' in BodyIndex, false);
  assert.equal('FakeBodyAdapter' in BodyPortMod, false);
  assert.equal(Object.getPrototypeOf(FakeBodyAdapter.prototype),BodyPort.prototype);
});

test('FakeBodyAdapter keeps advanceVoxel discrete even if its bot advertises physics',async t=>{
  const {b,ctx}=fixture({navigationMode:'engine',position:{x:.5,y:64,z:.5}});
  const host=b.navigationHost.bind(b);
  b.navigationHost=c=>{
    const h=host(c);
    h.bot.physics={simulatePlayer:()=>assert.fail('a discrete adapter cannot simulate a jump')};
    return h;
  };
  const active=[], plan=TripPlanner.prototype.plan;
  t.mock.method(TripPlanner.prototype,'plan',function(...args){
    active.push([this.spec.allowParkour,this.spec.allowLongParkour]);
    return plan.apply(this,args);
  });
  const r=await b.navigate(Goals.stand({x:3,y:64,z:0}),{allowParkour:true,allowLongParkour:true},ctx);
  assert.equal(r.reached,true);assert.ok(active.length>0);
  assert.ok(active.every(([short,long])=>short===false && long===false));
  assert.deepEqual(b.walks.map(s=>s.x),[1.5,2.5,3.5]);
});

const origin={ x:5,y:64,z:3 }, material='oak_planks';
function fixture(options) {
  const b=new FakeBodyAdapter(options); b.connect('local',1);
  const c=new AbortController();
  return { b,ctx:{ epoch:1,signal:c.signal,guard:()=>c.signal.throwIfAborted() } };
}
test('V2-A regression: fake dig reports the break and emits its authoritative receipts',async()=>{
  const {b,ctx}=fixture(), pos={x:1,y:64,z:0}, blocks=[], inventory=[];
  b.on('serverBlock',p=>blocks.push(p)); b.on('serverInventory',p=>inventory.push(p));
  b.setBlock(pos,'oak_log');
  assert.deepEqual(await b.execute('mc.dig',{pos,collect:true},ctx),{
    status:'ok',pos,block:'oak_log',dug:true,broken:true,obtained:1,effects:'confirmed',
  });
  assert.deepEqual(blocks.map(({epoch,pos,state})=>({epoch,pos,state})),[{epoch:1,pos,state:'air'}]);
  assert.deepEqual(inventory,[{epoch:1,seq:1}]);
});
test('dig captures early receipts, waits through slow mining and fences epoch and abort',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {b,ctx}=fixture({digConfirmTimeoutMs:10}), pos={x:1,y:64,z:0};
  const packet=(epoch,state,p=pos)=>b.emit('serverBlock',{epoch,pos:p,state});
  const dig=send=>b.verifier.verifyDig({epoch:b.epoch,pos,prevStateId:1,signal:ctx.signal},send);
  for (const state of ['water','lava','air','cave_air','void_air']) {
    const swing=Promise.withResolvers();
    const work=dig(()=>{ packet(1,state); return swing.promise; });
    t.mock.timers.tick(10000); swing.resolve(); await work;
  }
  const late=dig(()=>{});
  await new Promise(resolve=>setImmediate(resolve));
  t.mock.timers.tick(9); packet(1,'air'); await late;
  const timeout=assert.rejects(dig(()=>{ packet(0,'air'); packet(1,'air',{...pos,z:1}); }),{code:'UNCONFIRMED_EFFECT'});
  await new Promise(resolve=>setImmediate(resolve)); t.mock.timers.tick(10); await timeout;
  assert.equal(b.verifier.uncertainCells.size,1);
  b.setEpoch(2); assert.equal(b.verifier.uncertainCells.size,0);
  const expired=assert.rejects(dig(()=>{}),{code:'UNCONFIRMED_EFFECT'});
  b.setEpoch(3); await expired; assert.equal(b.verifier.uncertainCells.size,0);
  const stop=new AbortController();
  const aborted=assert.rejects(b.verifier.verifyDig({epoch:3,pos,prevStateId:1,signal:stop.signal},()=>{}),{code:'UNCONFIRMED_EFFECT'});
  stop.abort(); await aborted; assert.equal(b.verifier.uncertainCells.size,1);
  packet(3,'stone'); assert.equal(b.verifier.uncertainCells.size,1);
  packet(3,'cave_air'); assert.equal(b.verifier.uncertainCells.size,0); assert.equal(b.listenerCount('serverBlock'),0);
});
test('north-up terrain distinguishes steps, drops, obstacles, liquid, trees and unloaded cells',()=>{
  const { b }=fixture();
  const put=(x,z,dy,name)=>b.setBlock({ x,y:64+dy,z },name);
  put(1,-2,0,'lava'); put(2,-2,0,null); put(1,-3,0,'oak_log');
  put(0,-3,0,'stone'); put(0,-3,1,'stone'); put(4,0,0,'stone');
  put(-1,2,-1,'air'); for(const dy of [-1,-2,-3]) put(-2,2,dy,'air');
  put(1,-1,0,'water');
  const { grid,center }=scanAround(b);
  assert.equal(grid.length,17); assert.ok(grid.every(row=>row.length===17));
  const at=(x,z)=>grid[z+8][x+8];
  assert.deepEqual(center,{ x:0,y:64,z:0 });
  assert.equal(at(0,0),'@'); assert.equal(at(1,-2),'!'); assert.equal(at(1,2),'.');
  assert.equal(at(2,-2),'?'); assert.equal(at(1,-3),'T'); assert.equal(at(0,-3),'#');
  assert.equal(at(2,-3),'x'); assert.equal(at(0,-1),'x'); assert.equal(at(1,-1),'~');
  assert.equal(at(4,0),'^'); assert.equal(at(-1,2),','); assert.equal(at(-2,2),'v');
  assert.equal(scanAround(b,{radius:16}).grid.length,33); assert.equal(scanAround(b,{radius:4}).grid.length,9);
});

test('placement subscribes before send; cache and generic blockUpdate cannot prove success',async t=>{
  t.mock.timers.enable({ apis:['setTimeout'] });
  const { b,ctx }=fixture({ inventory:{ oak_planks:4 } });
  assert.equal(b.verifier.timeoutMs,5000);
  b.placementMode='hold';
  const pos={ x:1,y:64,z:0 }, packet={ epoch:1,pos,block:material };
  const request=()=>b.verifier.place({ epoch:1,pos,expectedState:material,signal:ctx.signal },
    ()=>b.sendPlacement(packet,ctx));
  let settled=false;
  const timeout=assert.rejects(request(),err=>err.code==='UNCONFIRMED_EFFECT' && err.details.effects==='unknown').then(()=>{ settled=true; });
  assert.equal(b.blockAt(pos),material);
  b.emit('blockUpdate',packet);
  b.emit('serverBlock',{ epoch:0,pos,state:material });
  b.emit('serverBlock',{ epoch:1,pos:{...pos,x:2},state:material });
  t.mock.timers.tick(4999); await Promise.resolve(); assert.equal(settled,false);
  assert.equal(b.listenerCount('serverBlock'),1);
  t.mock.timers.tick(1); await timeout;
  assert.equal(b.verifier.uncertainCells.size,1);
  assert.equal(b.listenerCount('serverBlock'),1);
  await assert.rejects(request(),{ code:'UNCONFIRMED_EFFECT' });
  assert.equal(b.placements.length,1);
  b.receivePlacement(packet,true);
  assert.equal(b.verifier.uncertainCells.size,0);
  assert.equal(b.listenerCount('serverBlock'),0);
});
test('server rejection, stale generation and late packets cannot confirm a new operation',async()=>{
  const { b,ctx }=fixture({ inventory:{oak_planks:5} });
  const pos={ x:1,y:64,z:0 }, packet={ epoch:1,pos,block:material };
  b.placementMode='reject';
  await assert.rejects(
    b.verifier.place({ epoch:1,pos,expectedState:material,before:5,startSeq:b.invSeq,signal:ctx.signal },()=>b.sendPlacement(packet,ctx)),
    { code:'UNCONFIRMED_EFFECT' }
  );
  assert.equal(b.count(material),5);
  b.placementMode='hold'; const p={ ...pos,z:1 };
  const wait=(epoch,fn)=>b.verifier.place({ epoch,pos:p,expectedState:material },fn);
  const old=wait(1,()=>{}); b.setEpoch(2);
  await assert.rejects(old,{code:'UNCONFIRMED_EFFECT'});
  const current=wait(2,()=>{});
  b.receivePlacement({ ...packet,pos:p },true);
  assert.equal(b.listenerCount('serverBlock'),1); assert.equal(b.count(material),5);
  b.emit('serverBlock',{ epoch:2,pos:p,state:material }); assert.equal((await current).confirmed,true);
});
test('authoritative block and inventory may arrive separately within the same confirmation window',async()=>{
  const {b}=fixture({inventory:{oak_planks:3}}),pos={x:1,y:64,z:0};
  const confirmed=b.verifier.place({epoch:1,pos,expectedState:material,before:3},()=>{
    b.emit('serverBlock',{epoch:1,pos,state:material});
  });
  assert.equal(b.listenerCount('serverBlock'),1);
  b.inventory.oak_planks=2; b.emit('serverInventory',{epoch:1});
  assert.equal((await confirmed).effects,'confirmed'); assert.equal(b.listenerCount('serverInventory'),0);
});
test('reflex selection is scoped to an epoch; stopping disables passive resumption',()=>{
  const a=new ReflexScheduler(1),b=new ReflexScheduler(2),all={ survival:'breathe',task:'follow',idle:'wander' };
  assert.equal(a.choose(1,all),'breathe'); assert.equal(a.choose(2,all),null);
  assert.equal(a.choose(1,{...all,survival:null}),'follow'); a.stop();
  assert.equal(a.choose(1,{ idle:'wander',task:'follow' }),null); assert.equal(a.choose(1,all),null);
  const fatal={id:'mc.move',args:{to:{x:0,y:65,z:0},route:'safe'},tier:10,epoch:1,stopGeneration:a.stopGeneration,sampleAt:Date.now(),hazard:'drowning',safeOnly:true};
  assert.equal(a.choose(1,{survival:fatal}),fatal);
  assert.equal(a.choose(1,{survival:{...fatal,hazard:undefined}}),null);
  a.setEpoch(3,'respawn');assert.equal(a.halted,true);assert.equal(a.choose(3,{survival:fatal}),null);
  assert.equal(b.choose(2,{ idle:'wander' }),'wander');
});

test('negative fractional feet, passable non-replaceable block and an empty placement target are different predicates',async()=>{
  const { b,ctx }=fixture({position:{x:-.4,y:64.01,z:.7},inventory:{oak_planks:1}});
  const pos={x:0,y:64,z:0};
  assert.ok(sameCell(b.pos,{x:-1,y:64,z:0})); assert.ok(!sameCell(b.pos,pos));
  b.setBlock(pos,'poppy');
  b.isPassable=p=>['air','poppy','grass'].includes(b.blockAt(p));
  b.blocksSight=p=>!b.isPassable(p);
  assert.ok(b.terrain().surfaceAt(pos)!=null); assert.equal(scanAround(b).grid[8][9],'.');
  assert.ok(b.terrain().clearRay({x:-.5,y:64.5,z:.5},{x:1.5,y:64.5,z:.5}));
  const denied = await b.execute('mc.use',{via:'block',aim:{pos},want:{block:material}},ctx);
  assert.deepEqual(
    { status: denied.status, dispatch: denied.dispatch, confirmed: denied.confirmed, reason: denied.reason },
    { status: 'blocked', dispatch: 'notSent', confirmed: false, reason: 'policy_denied' }
  );
  assert.equal(b.placements.length,0);
  // Vanilla 1.20.1 grass is replaceable when placing blocks.
  b.setBlock(pos,'grass');
  assert.equal(b.terrain().at(pos).isReplaceable,true);
});

test('body geometry and placement share the fractional surface and the engine reachFace goal',async()=>{
  const {b,ctx}=fixture({navigationMode:'engine',inventory:{oak_planks:1}});
  const p={x:1,y:64,z:0};
  b.setBlock(p,{name:'snow',properties:{layers:4}});
  assert.equal(b.terrain().surfaceAt(p),64.375);
  assert.ok(b.terrain().surfaceAt(p)!=null); assert.equal(scanAround(b).grid[8][9],'.');
  b.setBlock({...p,y:65},{name:'stone_slab',properties:{type:'top'}});
  assert.equal(b.terrain().surfaceAt(p),null);
  b.setBlock(p,'air'); b.setBlock({...p,y:65},'air');
  const goals=[],navigate=b.navigate.bind(b);
  b.navigate=(goal,...args)=>{goals.push(goal);return navigate(goal,...args);};
  assert.equal((await b.navigate(Goals.reachFace([p],'place',b.terrain()),{mode:'safe'},ctx)).reached,true);
  assert.equal(goals.length,1); assert.equal(goals[0].maxCoverage,1);
});

test('a local debit without a new inventory packet cannot confirm a server block',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {b}=fixture({inventory:{oak_planks:2}}), pos={x:1,y:64,z:0};
  const result=b.verifier.place({epoch:1,pos,expectedState:material,before:2,startSeq:0},()=>{
    b.inventory.oak_planks--;
    b.emit('serverInventory',{epoch:0,seq:3}); b.emit('serverInventory',{epoch:1,seq:0});
    b.emit('serverBlock',{epoch:1,pos,state:material});
  });
  const expired=assert.rejects(result,e=>e.code==='UNCONFIRMED_EFFECT' && e.details.effects==='unknown');
  t.mock.timers.tick(5000); await expired;
});

test('placement measures the post-equip baseline and accepts inventory before the block',async()=>{
  const {b,ctx}=fixture({inventory:{oak_planks:3}});
  const pos={x:1,y:64,z:0}, packet={epoch:1,pos,block:material};
  b.preparePlacement=()=>{ b.inventory.oak_planks=2; b.invSeq++; };
  let measured;
  const place=b.verifier.place.bind(b.verifier);
  b.verifier.place=(args,send)=>{ measured=[args.before,args.startSeq]; return place(args,send); };
  b.preparePlacement(packet,ctx);
  assert.equal((await b.verifier.place({epoch:1,pos,expectedState:material,before:b.authoritativeCount(material),startSeq:b.authoritativeInventorySeq(),signal:ctx.signal},()=>b.sendPlacement(packet,ctx))).confirmed,true);
  assert.deepEqual(measured,[2,1]); assert.equal(b.authoritativeCount(material),1);
  assert.equal(b.authoritativeInventorySeq(),2);
});

test('a proven pre-dispatch obstruction gets one alternate stand; a sent debit failure is not retried',async t=>{
  const {b,ctx}=fixture({position:{x:.5,y:64,z:.5},inventory:{oak_planks:2}}), pos={x:2,y:64,z:0};
  const poses=[];
  b.placementInput=(packet,lease)=>{
    poses.push(packet.pose?.stand);
    if(poses.length===1) throw new ContractError('NO_PLACEMENT_POSE','Pose changed just before send.',{details:{dispatch:'notSent'}});
    return ()=>b.sendPlacement(packet,lease);
  };
  await assert.rejects(
    b.verifier.place({epoch:1,pos,expectedState:material,signal:ctx.signal},()=>b.placementInput({epoch:1,pos,block:material,pose:{stand:cell(b.pos)}},ctx)()),
    {code:'NO_PLACEMENT_POSE'}
  );
  await b.verifier.place({epoch:1,pos,expectedState:material,signal:ctx.signal},()=>b.placementInput({epoch:1,pos,block:material,pose:{stand:{x:1,y:64,z:0}}},ctx)());
  assert.equal(poses.length,2);assert.notDeepEqual(poses[0],poses[1]);
  assert.equal(b.placements.length,1);assert.equal(b.verifier.uncertainCells.size,0);
  t.mock.timers.enable({apis:['setTimeout']});
  const other={x:3,y:64,z:0};
  b.receivePlacement=packet=>{b.setBlock(packet.pos,material);b.emit('serverBlock',{epoch:1,pos:packet.pos,state:material});};
  const second=assert.rejects(
    b.verifier.place({epoch:1,pos:other,expectedState:material,before:1,startSeq:b.invSeq,signal:ctx.signal},()=>b.sendPlacement({epoch:1,pos:other,block:material},ctx)),
    err=>err.code==='UNCONFIRMED_EFFECT' && err.details.dispatch==='inDoubt'
  );
  await new Promise(resolve=>setImmediate(resolve));
  t.mock.timers.tick(5000);await second;
  assert.equal(b.placements.length,2);
  assert.equal(b.verifier.uncertainCells.has('3,64,0'),true);
});

test('an observed existing match is separate from a new placement and pre-send revocation writes nothing',async()=>{
  const {b}=fixture(), pos={x:1,y:64,z:0};
  const args={epoch:1,pos,expectedState:material};
  const r=await b.verifier.place({...args,observedExisting:{epoch:1,pos,state:material}},()=>assert.fail('sent an existing match'));
  assert.equal(r.alreadySatisfied,true);assert.equal(r.confirmed,false);
  const stop=new AbortController();
  await assert.rejects(b.verifier.place({...args,signal:stop.signal,beforeSend:()=>stop.abort()},()=>assert.fail('sent after stop')),
    err=>err.code==='INTERRUPTED' && err.details.dispatch==='notSent');
  assert.equal(b.verifier.uncertainCells.size,0);
});

test('BodyPort forwards lastSlot on authoritativeCount and FakeBodyAdapter handles defense ctx.targetId and blocked retreats',async()=>{
  const {b,ctx}=fixture({inventory:{oak_log:2}});
  b.entities=[{id:9,name:'zombie',type:'mob',pos:{x:1,y:64,z:0}}];
  for (let x=-2;x<=2;x++) for (let z=-2;z<=2;z++) if (Math.abs(x)===2 || Math.abs(z)===2) {
    b.setBlock({x,y:64,z},'stone'); b.setBlock({x,y:65,z},'stone');
  }
  let receivedLastSlot;
  b.count=(name,lastSlot=45)=>{receivedLastSlot=lastSlot;return b.inventory[name]??0;};
  assert.equal(b.authoritativeCount('oak_log',44),2);
  assert.equal(receivedLastSlot,44);
  const blocked=await b.execute('mc.move',{awayFrom:{x:1,y:64,z:0},distance:8,route:'safe'},{...ctx,defense:true,targetId:9});
  assert.equal(blocked.status,'blocked');
  assert.equal(blocked.reached,false);
});

test('FakeBodyAdapter supports worldSnapshot certainty, toolSnapshot, threatSample, and multi-type findBlocks',async()=>{
  const {b,ctx}=fixture({inventory:{iron_pickaxe:1,oak_planks:4,cooked_beef:2},armor:{head:'iron_helmet'}});
  b.armor.head='iron_helmet';
  b.setBlock({x:1,y:64,z:0},'furnace');
  b.setBlock({x:2,y:64,z:0},'blast_furnace');
  b.predictions.set('1,64,0','furnace');
  const snap=b.worldSnapshot({tag:'unit'});
  assert.equal(snap.scope.tag,'unit');
  assert.equal(snap.readCell({x:1,y:64,z:0}).state,'uncertain');
  assert.equal(snap.readCell({x:2,y:64,z:0}).state,'known');
  b.setBlock({x:5,y:64,z:0},null);
  assert.equal(snap.readCell({x:5,y:64,z:0}).state,'unloaded');

  const multi=b.findBlocks({blocks:['furnace','blast_furnace'],radius:8,limit:4});
  assert.deepEqual(multi.map(m=>m.block),['furnace','blast_furnace']);

  const tools=b.toolSnapshot();
  assert.equal(tools.inventorySeq,0);
  assert.equal(tools.usableTools[0].type,'pickaxe');
  assert.equal(tools.usableTools[0].tier,'iron');
  assert.equal(tools.materials.oak_planks,4);
  assert.equal(tools.food.bestSafe,'cooked_beef');

  b.entities=[{id:7,name:'creeper',type:'mob',pos:{x:3,y:64,z:0},fusing:true}];
  const threat=b.threatSample();
  assert.equal(threat.armor,2);
  assert.equal(threat.threats[0].fusing,true);

  const blockedCombat=await b.execute('mc.attack',{entityId:7,maxHits:1},ctx);
  assert.ok(blockedCombat);
});

test('FakeBodyAdapter.probeNavigation probes GoalSet read-only with zero movement, zero writes, and epoch/stopGeneration fencing',async()=>{
  const {b,ctx}=fixture({navigationMode:'engine'});
  b.setBlock({x:8,y:64,z:0},'oak_log');
  const startPos={...b.pos};
  const goalSet=new GoalSet({kind:'face',targets:[{id:'log',ref:{x:8,y:64,z:0}}]});
  const res=await b.probeNavigation(goalSet,{mode:'safe'},{...ctx,stopGeneration:0});
  assert.equal(res.reached,false);
  assert.equal(res.diagnosis.code,'route_available');
  assert.deepEqual(res.coveredIds,['log']);
  assert.deepEqual(res.edits,{broken:0,placed:0,opened:0});
  assert.deepEqual(b.pos,startPos);
  assert.equal(b.walks.length,0);
  assert.equal(b.placements.length,0);

  // Stale epoch and stale stopGeneration abort probe cleanly.
  const staleEpoch=await b.probeNavigation(goalSet,{mode:'safe'},{...ctx,epoch:99});
  assert.equal(staleEpoch.reached,false);
  assert.equal(staleEpoch.reason,'interrupted');

  b.stopGeneration=2;
  const staleStop=await b.probeNavigation(goalSet,{mode:'safe'},{...ctx,stopGeneration:1});
  assert.equal(staleStop.reached,false);
  assert.equal(staleStop.reason,'interrupted');
});

test('BodyPort & FakeBodyAdapter expose clearRay visibility, held tool slot 36, sectionRev, stopGeneration, unreachableCache, and resampleReflex',()=>{
  const base=new FakeBodyAdapter({inventory:{iron_sword:1},position:{x:0,y:64,z:0}});
  base.connect('local',1);
  base.heldItem='iron_sword';
  assert.ok(base.unreachableCache);
  assert.equal(base.hasActiveHazard('lava'),false);
  base.recordForegroundAnchor({targetPos:{x:1,y:64,z:0}});

  base.setStopGeneration(3,1000);
  assert.equal(base.stopGeneration,3);
  base.setStopGeneration(2,2000);
  assert.equal(base.stopGeneration,3);

  base.worldQuery=()=>({sectionRev:7});
  assert.equal(base.worldSnapshot().sectionRev,7);
  assert.equal(base.toolSnapshot().usableTools[0].slot,36);

  base.entities=[{id:12,name:'skeleton',type:'mob',pos:{x:6,y:64,z:0}}];
  const rays=[];
  base.clearRay=(eye,target)=>{ rays.push({eye,target}); return false; };
  const sample=base.threatSample();
  assert.equal(sample.scope.sectionRev,7);
  assert.equal(sample.threats[0].hasLineOfSight,false);
  assert.equal(sample.threats[0].rangedLos,false);
  assert.deepEqual(rays[0].target,{x:6,y:64.9,z:0});

  base.entities=[{id:12,name:'skeleton',type:'mob',pos:{x:9,y:64,z:2}}];
  const resampled=base.resampleReflex({tier:20,id:'mc.move',targetId:12,args:{awayFrom:{x:6,y:64,z:0},distance:12,route:'safe'}});
  assert.deepEqual(resampled.args.awayFrom,{x:9,y:64,z:2});
  base.entities=[];
  assert.equal(base.resampleReflex({tier:20,id:'mc.move',targetId:12,args:{awayFrom:{x:9,y:64,z:2},distance:12,route:'safe'}}),null);
});

test('fake body collects the high shelf stack at rest using the inflated player box',()=>{
  const {b}=fixture({position:{x:.5,y:64,z:.5}});
  b.entities.push({id:11,item:'diamond',pos:{x:1.5,y:65,z:.5}},{id:12,item:'diamond',pos:{x:.5,y:63.25,z:.5}});
  b.collectNearbyDrops();assert.equal(b.authoritativeCount('diamond'),1);assert.deepEqual(b.entities.map(e=>e.id),[12]);
});

test('Stage 1 Batch 5C: TerrainView.clearRay 3D DDA matches brute-force AABB across edge cases and cuts 24m voxel reads',async()=>{
  const { TerrainView } = await import('../../dist/body/navigation/index.js');
  const cube=[[0,0,0,1,1,1]], eps=1e-7, axes=['x','y','z'];
  const rayHitsRef=(a,b,box,pad)=>{
    let near=0, far=1;
    for (const [i,k] of axes.entries()) {
      const p=pad?.[k]??0;
      for (const [v,w] of [[a[k]+p-box[i],b[k]-box[i]],[box[i+3]-a[k]+p,box[i+3]-b[k]]]) {
        if (v<=0 && w<=0) return false;
        if (v<=0) near=Math.max(near,v/(v-w));
        else if (w<=0) far=Math.min(far,v/(v-w));
        if (far<=near+eps) return false;
      }
    }
    return true;
  };
  const bruteClear=(terrain,a,b,pad)=>{
    const lo=k=>Math.floor(Math.min(a[k]-(pad?.[k]??0),b[k]));
    const hi=k=>Math.floor(Math.max(a[k]+(pad?.[k]??0),b[k]));
    for (let x=lo('x');x<=hi('x');x++)
      for (let z=lo('z');z<=hi('z');z++)
        for (let y=lo('y')-1;y<=hi('y');y++) {
          const v=terrain.at({x,y,z});
          if ((v.loaded?v.shapes:cube).some(s=>rayHitsRef(a,b,s.map((n,i)=>n+[x,y,z][i%3]),pad))) return false;
        }
    return true;
  };

  const blocks=new Map([
    ['-3,64,-3',{name:'stone'}],
    ['2,64,0',{name:'oak_fence'}],
    ['-4,64,2',{name:'cobblestone_wall'}],
    ['4,65,4',{name:'stone_slab',properties:{type:'bottom'}}],
    ['-2,66,-1',{name:'stone_slab',properties:{type:'top'}}],
    ['6,64,6',null],
    ['1,63,1',null],
  ]);
  let reads=0;
  const tv=new TerrainView({
    rawBlock(p) {
      reads++;
      const k=`${p.x},${p.y},${p.z}`;
      return blocks.has(k) ? blocks.get(k) : {name:'air'};
    },
  });

  const cases=[
    // Cardinal & negative coords (>4.5)
    [{x:0.5,y:64.5,z:0.5},{x:8.5,y:64.5,z:0.5},undefined,false], // fence at (2,64,0)
    [{x:0.5,y:65.25,z:0.5},{x:8.5,y:65.25,z:0.5},undefined,false], // 1.5-high fence protrusion into y=65
    [{x:0.5,y:65.6,z:0.5},{x:8.5,y:65.6,z:0.5},undefined,true], // clears above fence
    [{x:-6.5,y:65.25,z:2.5},{x:1.5,y:65.25,z:2.5},undefined,false], // wall protrusion at (-4,64,2)
    [{x:0.5,y:64.5,z:0.5},{x:-6.5,y:64.5,z:-6.5},undefined,false], // negative diagonal hitting (-3,64,-3)
    // Slabs
    [{x:1.5,y:65.2,z:1.5},{x:7.5,y:65.2,z:7.5},undefined,false], // hits bottom slab at (4,65,4)
    [{x:1.5,y:65.7,z:1.5},{x:7.5,y:65.7,z:7.5},undefined,true], // clears above bottom slab
    [{x:-5.5,y:66.7,z:-2.5},{x:1.5,y:66.7,z:0.5},undefined,false], // hits top slab at (-2,66,-1)
    [{x:-5.5,y:66.2,z:-2.5},{x:1.5,y:66.2,z:0.5},undefined,true], // clears under top slab
    // Unloaded cells
    [{x:0.5,y:64.5,z:0.5},{x:9.5,y:64.5,z:9.5},undefined,false], // hits unloaded (6,64,6)
    [{x:0.5,y:64.5,z:0.5},{x:3.5,y:64.5,z:3.5},undefined,true], // unloaded (1,63,1) below does not block y=64.5
    // Grazing boundaries & pad
    [{x:1.0,y:65.0,z:0.5},{x:8.0,y:65.0,z:0.5},undefined,false], // fence protrusion hits exact y=65.0 plane
    [{x:-8.0,y:64.0,z:-8.0},{x:8.0,y:64.0,z:8.0},undefined,true], // exact integer diagonal through y=64.0
    [{x:-5.0,y:64.95,z:0.5},{x:4.0,y:64.95,z:0.5},{x:0.19,y:0.09,z:0.19},false], // padded ray catching protrusion/fence
  ];

  for (const [a,b,pad,expected] of cases) {
    assert.equal(tv.clearRay(a,b,pad),expected);
    assert.equal(tv.clearRay(a,b,pad),bruteClear(tv,a,b,pad));
  }

  // Random fuzz equivalence against brute-force AABB
  let seed=424242;
  const rand=()=>{ seed=(seed*1664525+1013904223)>>>0; return seed/4294967296; };
  for (let i=0;i<500;i++) {
    const pick=()=> (rand()-0.5)*16;
    const a={x:pick(),y:62+rand()*6,z:pick()};
    const b={x:pick(),y:62+rand()*6,z:pick()};
    const pad=rand()<0.25?{x:0.19,y:0.09,z:0.19}:undefined;
    assert.equal(tv.clearRay(a,b,pad),bruteClear(tv,a,b,pad),`fuzz ray ${i}`);
  }

  // 24m 3D diagonal ray visits far fewer voxels than brute-force AABB (15*16*15 = 3600).
  blocks.clear();
  reads=0;
  assert.equal(tv.clearRay({x:-7.5,y:60.5,z:-7.5},{x:6.5,y:74.5,z:6.5}),true);
  assert.ok(reads<120,`Expected DDA <120 voxel reads for 24m diagonal, got ${reads}`);
  assert.equal(tv.clearRay({x:Infinity,y:64,z:0},{x:0,y:64,z:0}),false);
  assert.equal(tv.clearRay({x:0,y:NaN,z:0},{x:10,y:64,z:0}),false);
});

test('representative V5 capabilities execute cleanly via FakeBodyAdapter',async()=>{
  const {b,ctx}=fixture({
    inventory:{oak_planks:2,iron_sword:1,shield:1},
    position:{x:0.5,y:64,z:0.5},
  });

  const moved=await b.execute('mc.move',{to:{x:2,y:64,z:0},range:1,route:'safe'},ctx);
  assert.equal(moved.reached,true);
  assert.equal(moved.effects,'confirmed');

  const workCell={x:3,y:64,z:0};
  b.setBlock(workCell,'oak_log');
  const dug=await b.execute('mc.dig',{pos:workCell,collect:true},ctx);
  assert.deepEqual(dug,{status:'ok',pos:workCell,block:'oak_log',dug:true,broken:true,obtained:1,effects:'confirmed'});
  assert.equal(b.blockAt(workCell),'air');

  const equippedPlanks=await b.execute('mc.equip',{item:'oak_planks'},ctx);
  assert.deepEqual(equippedPlanks,{status:'ok',item:'oak_planks',destination:'hand',equipped:true,effects:'confirmed'});
  const placed=await b.execute('mc.use',{via:'block',held:'oak_planks',aim:{pos:{x:3,y:63,z:0},normal:{x:0,y:1,z:0}},want:{block:'oak_planks'}},ctx);
  assert.equal(placed.confirmed,true);
  assert.equal(placed.effects,'confirmed');
  assert.equal(b.blockAt(workCell),'oak_planks');
  assert.equal(b.count('oak_planks'),1);

  const equipped=await b.execute('mc.equip',{item:'iron_sword'},ctx);
  assert.deepEqual(equipped,{status:'ok',item:'iron_sword',destination:'hand',equipped:true,effects:'confirmed'});
  assert.equal(b.heldItem,'iron_sword');

  b.entities.push({id:21,name:'zombie',type:'hostile',pos:{x:1.5,y:64,z:2.0},hitsToKill:1});
  const attacked=await b.execute('mc.attack',{target:'zombie',maxHits:2},ctx);
  assert.equal(attacked.hits,1);
  assert.equal(attacked.confirmedHits,1);
  assert.equal(attacked.killed,true);
  assert.equal(attacked.effects,'confirmed');
});

test('FakeBodyAdapter & BodyPort support observeBox, includeProps, extended mc.find, offhand equip alias, and snapshot enrichments', async () => {
  const { b, ctx } = fixture({
    inventory: { shield: 1 },
    position: { x: 0.5, y: 64, z: 0.5 },
  });
  const snap = await b.execute('mc.observe', { what: 'state' }, ctx);
  assert.equal(snap.onGround, true);
  assert.equal(snap.oxygen, 20);
  assert.ok(Array.isArray(snap.potionEffects));
  assert.equal(snap.hotbar.length, 9);
  assert.equal(typeof snap.loadedChunkRadius, 'number');

  b.setBlock({ x: 1, y: 64, z: 0 }, 'water', { level: 0 });
  b.setBlock({ x: 2, y: 64, z: 0 }, 'water', { level: 0 });
  b.setBlock({ x: 1, y: 12, z: 0 }, 'diamond_ore');
  b.setBlock({ x: 2, y: 12, z: 0 }, 'diamond_ore');
  b.setBlock({ x: 3, y: 64, z: 0 }, 'crafting_table');

  const obsBlocks = await b.execute('mc.observe', { what: 'blocks', positions: [{ x: 1, y: 64, z: 0 }], includeProps: true }, ctx);
  assert.equal(obsBlocks.blocks[0].properties.level, 0);

  const obsBox = await b.execute('mc.observe', { what: 'box', min: { x: 1, y: 64, z: 0 }, max: { x: 3, y: 64, z: 0 }, includeProps: true }, ctx);
  assert.deepEqual(obsBox.size, { x: 3, y: 1, z: 1 });
  assert.equal(obsBox.complete, true);
  assert.deepEqual(obsBox.palette[0], { block: 'water', props: { level: 0 } });
  assert.deepEqual(obsBox.rle, [[0, 2], [1, 1]]);

  const ores = await b.execute('mc.find', { kind: 'blocks', names: ['#ores', '#stations'], yMin: 10, yMax: 20, radius: 64, cluster: true }, ctx);
  assert.equal(ores.length, 1);
  assert.equal(ores[0].block, 'diamond_ore');
  assert.equal(ores[0].count, 2);

  const stillWater = await b.execute('mc.find', { kind: 'blocks', name: '#fluids', props: { level: 0 } }, ctx);
  assert.equal(stillWater.length, 2);

  b.entities.push(
    { id: 30, name: 'zombie', type: 'mob', health: 18, pos: { x: 3.5, y: 64, z: 0.5 } },
    { id: 31, name: 'cow', type: 'animal', health: 10, pos: { x: 1.5, y: 64, z: 0.5 } }
  );
  const hostiles = await b.execute('mc.find', { kind: 'entities', category: 'hostile' }, ctx);
  assert.equal(hostiles.length, 1);
  assert.equal(hostiles[0].name, 'zombie');
  assert.equal(hostiles[0].category, 'hostile');
  assert.equal(hostiles[0].health, 18);

  const eqOff = await b.execute('mc.equip', { item: 'shield', destination: 'offhand' }, ctx);
  assert.equal(eqOff.status, 'ok');
  assert.equal(eqOff.destination, 'off-hand');
  const eqMissing = await b.execute('mc.equip', { item: 'elytra' }, ctx);
  assert.equal(eqMissing.status, 'blocked');
  assert.equal(eqMissing.reason, 'missing_item');
});

test('FakeBodyAdapter.digAt defaults to collect:false, checks reach/requireDrops, BodyPort.observeBlocks allows 48m, and mc.find forwards origin', async () => {
  const { b, ctx } = fixture({ position: { x: 0.5, y: 64, z: 0.5 } });
  const logPos = { x: 1, y: 64, z: 0 };
  b.setBlock(logPos, 'oak_log');
  const invEvents = [];
  b.on('serverInventory', ev => invEvents.push(ev));
  const dugDefault = await b.execute('mc.dig', { pos: logPos }, ctx);
  assert.deepEqual(dugDefault, { status: 'ok', pos: logPos, block: 'oak_log', dug: true, broken: true, obtained: 0, effects: 'confirmed' });
  assert.equal(b.count('oak_log'), 0);
  assert.equal(invEvents.length, 0);

  const orePos = { x: 1, y: 64, z: 1 };
  b.setBlock(orePos, 'iron_ore');
  const needsTool = await b.execute('mc.dig', { pos: orePos, requireDrops: true }, ctx);
  assert.equal(needsTool.status, 'blocked');
  assert.equal(needsTool.reason, 'needs_tool');

  const farPos = { x: 12, y: 64, z: 0 };
  b.setBlock(farPos, 'oak_log');
  const outOfReach = await b.execute('mc.dig', { pos: farPos, autoApproach: false }, ctx);
  assert.equal(outOfReach.status, 'blocked');
  assert.equal(outOfReach.reason, 'out_of_reach');

  const edge48 = { x: 48, y: 64, z: 0 };
  b.setBlock(edge48, 'stone');
  const obs48 = await b.execute('mc.observe', { what: 'blocks', positions: [edge48] }, ctx);
  assert.equal(obs48.blocks[0].state, 'known');
  assert.equal(obs48.blocks[0].block, 'stone');
  assert.throws(
    () => b.execute('mc.observe', { what: 'blocks', positions: [{ x: 49, y: 64, z: 0 }] }, ctx),
    err => err.code === 'BAD_ARGUMENT'
  );

  b.entities.push(
    { id: 50, name: 'cow', type: 'animal', pos: { x: 1.5, y: 64, z: 0.5 } },
    { id: 51, name: 'zombie', type: 'mob', pos: { x: 30.5, y: 64, z: 0.5 } },
    { id: 52, item: 'diamond', count: 1, pos: { x: 2.5, y: 64, z: 0.5 } },
    { id: 53, item: 'emerald', count: 1, pos: { x: 31.5, y: 64, z: 0.5 } }
  );
  const remoteOrigin = { x: 30, y: 64, z: 0 };
  const foundEntities = await b.execute('mc.find', { kind: 'entities', origin: remoteOrigin, radius: 4, limit: 5 }, ctx);
  assert.deepEqual(foundEntities.map(e => e.id), [51]);
  const foundDrops = await b.execute('mc.find', { kind: 'drops', origin: remoteOrigin, radius: 4, limit: 5 }, ctx);
  assert.deepEqual(foundDrops.map(d => d.id), [53]);
});

test('R2-SF4: FakeBodyAdapter.digAt checks blockLoot/Silk Touch under requireDrops and spawns deferred drop entities when collect is false', async () => {
  // (a) glass + requireDrops:true without Silk Touch is blocked with needs_tool; with Silk Touch it succeeds.
  const glassPos = { x: 1, y: 64, z: 0 };
  const plain = fixture({ position: { x: 0.5, y: 64, z: 0.5 } });
  plain.b.setBlock(glassPos, 'glass');
  const glassBlocked = await plain.b.execute('mc.dig', { pos: glassPos, requireDrops: true }, plain.ctx);
  assert.deepEqual(glassBlocked, {
    status: 'blocked',
    pos: glassPos,
    block: 'glass',
    dug: false,
    broken: false,
    obtained: 0,
    effects: 'confirmed',
    dispatch: 'notSent',
    reason: 'needs_tool',
  });
  assert.equal(plain.b.blockAt(glassPos), 'glass');

  const silk = fixture({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventorySlots: { 36: { name: 'diamond_pickaxe', count: 1, enchants: [{ name: 'silk_touch', lvl: 1 }] } },
  });
  silk.b.setBlock(glassPos, 'glass');
  const glassSilk = await silk.b.execute('mc.dig', { pos: glassPos, requireDrops: true, collect: true }, silk.ctx);
  assert.deepEqual(glassSilk, {
    status: 'ok',
    pos: glassPos,
    block: 'glass',
    dug: true,
    broken: true,
    obtained: 1,
    effects: 'confirmed',
  });
  assert.equal(silk.b.count('glass'), 1);

  // (b) collect:false spawns a ground drop entity in b.entities without crediting inventory until collectNearbyDrops().
  const { b, ctx } = fixture({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: { wooden_pickaxe: 1 },
  });
  const stonePos = { x: 1, y: 64, z: 0 };
  b.setBlock(stonePos, 'stone');
  const dropEvents = [];
  b.on('drop', ev => dropEvents.push(ev));

  const dug = await b.execute('mc.dig', { pos: stonePos, collect: false, requireDrops: true }, ctx);
  assert.deepEqual(dug, {
    status: 'ok',
    pos: stonePos,
    block: 'stone',
    dug: true,
    broken: true,
    obtained: 0,
    effects: 'confirmed',
  });
  assert.equal(b.count('cobblestone'), 0);
  assert.equal(b.entities.length, 1);
  assert.deepEqual(b.entities[0], {
    id: 1,
    entityId: 1,
    type: 'item',
    name: 'item',
    item: 'cobblestone',
    count: 1,
    pos: { x: 1.5, y: 64.2, z: 0.5 },
  });
  assert.equal(dropEvents.length, 1);
  assert.equal(dropEvents[0].type, 'spawn');
  assert.equal(dropEvents[0].drop.item, 'cobblestone');

  const foundDrops = await b.execute('mc.find', { kind: 'drops', radius: 4, limit: 5 }, ctx);
  assert.equal(foundDrops.length, 1);
  assert.equal(foundDrops[0].item, 'cobblestone');

  b.collectNearbyDrops();
  assert.equal(b.count('cobblestone'), 1);
  assert.equal(b.entities.length, 0);
  assert.equal(dropEvents.length, 2);
  assert.equal(dropEvents[1].type, 'collect');
  assert.equal(dropEvents[1].item, 'cobblestone');
});

test('R2-SF4: FakeBodyAdapter.digAt evaluates harvest eligibility and Silk Touch on the same tool stack', async () => {
  const orePos = { x: 1, y: 64, z: 0 };

  // Silk Touch wooden_axe + plain iron_pickaxe on diamond_ore must use iron_pickaxe and drop diamond, never diamond_ore.
  const mixed = fixture({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventorySlots: {
      36: { name: 'wooden_axe', count: 1, enchants: [{ name: 'silk_touch', lvl: 1 }] },
      37: { name: 'iron_pickaxe', count: 1 },
    },
  });
  mixed.b.heldItem = 'wooden_axe';
  mixed.b.setBlock(orePos, 'diamond_ore');
  const oreRes = await mixed.b.execute('mc.dig', { pos: orePos, requireDrops: true, collect: true }, mixed.ctx);
  assert.deepEqual(oreRes, {
    status: 'ok',
    pos: orePos,
    block: 'diamond_ore',
    dug: true,
    broken: true,
    obtained: 1,
    effects: 'confirmed',
  });
  assert.equal(mixed.b.count('diamond'), 1);
  assert.equal(mixed.b.count('diamond_ore'), 0);

  // Silk Touch wooden_axe alone cannot harvest diamond_ore under requireDrops:true.
  const axeOnly = fixture({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventorySlots: {
      36: { name: 'wooden_axe', count: 1, enchants: [{ name: 'silk_touch', lvl: 1 }] },
    },
  });
  axeOnly.b.setBlock(orePos, 'diamond_ore');
  const axeBlocked = await axeOnly.b.execute('mc.dig', { pos: orePos, requireDrops: true }, axeOnly.ctx);
  assert.equal(axeBlocked.status, 'blocked');
  assert.equal(axeBlocked.reason, 'needs_tool');
  assert.equal(axeOnly.b.blockAt(orePos), 'diamond_ore');

  // For glass (!harvestTools): held plain pickaxe drops nothing when requireDrops:false; requireDrops:true selects Silk Touch axe.
  const glassPos = { x: 1, y: 64, z: 1 };
  const glassMixed = fixture({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventorySlots: {
      36: { name: 'iron_pickaxe', count: 1 },
      37: { name: 'wooden_axe', count: 1, enchants: [{ name: 'silk_touch', lvl: 1 }] },
    },
  });
  glassMixed.b.heldItem = 'iron_pickaxe';
  glassMixed.b.setBlock(glassPos, 'glass');
  const glassNoDrop = await glassMixed.b.execute('mc.dig', { pos: glassPos, requireDrops: false, collect: true }, glassMixed.ctx);
  assert.equal(glassNoDrop.dug, true);
  assert.equal(glassNoDrop.obtained, 0);
  assert.equal(glassMixed.b.count('glass'), 0);

  glassMixed.b.setBlock(glassPos, 'glass');
  const glassRequired = await glassMixed.b.execute('mc.dig', { pos: glassPos, requireDrops: true, collect: true }, glassMixed.ctx);
  assert.equal(glassRequired.dug, true);
  assert.equal(glassRequired.obtained, 1);
  assert.equal(glassMixed.b.count('glass'), 1);
});

test('W2B: FakeBodyAdapter parity covers bedWorks, isSleeping, knownContainers, express, scanAround ?, move dispatch, drop selfClearingThrow, and combatWeaponSwaps', async () => {
  const { b, ctx } = fixture({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventorySlots: { 36: { name: 'cobblestone', count: 4 }, 37: { name: 'diamond_sword', count: 1 } },
  });

  // bedWorks & isSleeping in snapshot
  assert.equal(b.bedWorks(), true);
  assert.equal(b.snapshot().bedWorks, true);
  assert.equal(b.snapshot().isSleeping, false);
  b.worldDimension = 'the_nether';
  assert.equal(b.bedWorks(), false);
  assert.equal(b.snapshot().bedWorks, false);
  b.worldDimension = 'overworld';
  b.isSleeping = true;
  assert.equal(b.snapshot().isSleeping, true);
  b.isSleeping = false;

  // ContainerMemory + knownContainers + mc.observe containers
  b.containerMemory.recordSnapshot({
    epoch: 1,
    dimension: 'overworld',
    pos: { x: 3, y: 64, z: 0 },
    containerType: 'chest',
    slots: [{ slot: 0, name: 'oak_log', count: 5 }],
  });
  const known = b.knownContainers(16);
  assert.equal(known.length, 1);
  assert.deepEqual(known[0].pos, { x: 3, y: 64, z: 0 });
  const obsC = await b.execute('mc.observe', { what: 'containers', radius: 16 }, ctx);
  assert.equal(obsC.containers.length, 1);
  b.setEpoch(2);
  assert.equal(b.knownContainers(16).length, 0);
  b.setEpoch(1);

  // express parity
  const expressed = b.express('wave', { entityId: 9 }, ctx);
  assert.equal(expressed, true);
  assert.equal(b.expressions.at(-1)?.kind, 'wave');

  // scanAround '?' uncertainty marker via unified terrain/isCellUncertain
  b.setBlock({ x: 2, y: 64, z: 0 }, 'stone');
  b.verifier.uncertainCells.add('2,64,0');
  const scanned = scanAround(b, { radius: 4 });
  assert.equal(scanned.grid[4][6], '?');
  b.verifier.uncertainCells.clear();

  // Truthful dispatch: 'notSent' when move is blocked pre-dispatch
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    b.setBlock({ x: dx, y: 64, z: dz }, 'stone');
    b.setBlock({ x: dx, y: 65, z: dz }, 'stone');
  }
  const blockedMove = await b.execute('mc.move', { to: { x: 2, y: 64, z: 0 }, route: 'safe' }, { ...ctx, deadline: Date.now() + 200 });
  assert.equal(blockedMove.status, 'blocked');
  assert.equal(blockedMove.dispatch, 'notSent');

  // drop selfClearingThrow & attackEntity weaponSwapped/combatWeaponSwaps parity
  const dropped = await b.drop({ item: 'cobblestone', count: 2, selfClearingThrow: true }, ctx);
  assert.equal(dropped.status, 'ok');
  assert.equal(dropped.selfClearingThrow, true);

  b.entities.push({ id: 88, name: 'zombie', type: 'mob', pos: { x: 2.0, y: 64, z: 0.5 }, hp: 4 });
  const hit = await b.execute('mc.attack', { entityId: 88, maxHits: 1 }, ctx);
  assert.equal(hit.status, 'ok');
  assert.equal(typeof hit.weaponSwapped, 'boolean');
  assert.equal(typeof hit.combatWeaponSwaps, 'number');
});

test('Wave 4 parity: BodyPort live shield.raised and FakeBodyAdapter open_face, held fire, and ranged mc.attack', async () => {
  // 1. BodyPort.threatSample reads live shield.raised when provided by snapshot
  class LiveShieldPort extends BodyPort {
    snapshot() {
      return {
        position: { x: 0.5, y: 64, z: 0.5 },
        health: 20,
        food: 20,
        equipment: { offhand: 'shield' },
        shieldRaised: true,
      };
    }
    nearbyEntities() { return []; }
  }
  const port = new LiveShieldPort();
  assert.equal(port.threatSample().shield.equipped, true);
  assert.equal(port.threatSample().shield.raised, true);

  // 2. FakeBodyAdapter mc.find exposedOnly: 'open_face'
  const { b, ctx } = fixture({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventorySlots: {
      36: { name: 'bow', count: 1 },
      37: { name: 'arrow', count: 6 },
      45: { name: 'shield', count: 1 },
    },
  });
  // Stone-buried ore except open_face slab vs lava-neighbor ore (placed off firing lane z=0)
  for (const [dx, dy, dz] of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
    b.setBlock({ x: 3 + dx, y: 64 + dy, z: -4 + dz }, 'stone');
    b.setBlock({ x: 6 + dx, y: 64 + dy, z: -4 + dz }, 'stone');
  }
  b.setBlock({ x: 3, y: 64, z: -4 }, 'iron_ore');
  b.setBlock({ x: 3, y: 65, z: -4 }, 'stone_slab', { type: 'top' }); // non-full open face above
  b.setBlock({ x: 6, y: 64, z: -4 }, 'iron_ore');
  b.setBlock({ x: 6, y: 65, z: -4 }, 'lava'); // lava is NEVER open_face

  const openOre = await b.execute('mc.find', { kind: 'blocks', name: 'iron_ore', exposedOnly: 'open_face', radius: 12 }, ctx);
  assert.equal(openOre.length, 1);
  assert.deepEqual(openOre[0].pos, { x: 3, y: 64, z: -4 });

  // 3. FakeBodyAdapter mc.use({ via: 'held', gesture: 'fire' })
  b.heldItem = 'bow';
  b.entities.push({ id: 70, name: 'zombie', type: 'mob', pos: { x: 10.5, y: 64, z: 0.5 }, hp: 20 });
  const fired = await b.execute('mc.use', { via: 'held', gesture: 'fire', aim: { entityId: 70 } }, ctx);
  assert.equal(fired.status, 'ok');
  assert.equal(fired.fired, true);
  assert.equal(fired.weapon, 'bow');
  assert.ok(fired.aim && Number.isFinite(fired.aim.yaw) && Number.isFinite(fired.aim.pitch));
  assert.equal(b.count('arrow'), 5);

  // Blocked line-of-fire
  b.setBlock({ x: 5, y: 65, z: 0 }, 'stone');
  const wallBlocked = await b.execute('mc.use', { via: 'held', gesture: 'fire', aim: { entityId: 70 } }, ctx);
  assert.equal(wallBlocked.status, 'blocked');
  assert.equal(wallBlocked.reason, 'line_of_fire_blocked');
  b.setBlock({ x: 5, y: 65, z: 0 }, 'air');

  // Friendly player in aim -> POLICY_DENIED
  b.entities.push({ id: 71, name: 'Alex', username: 'Alex', type: 'player', pos: { x: 5.5, y: 64, z: 0.5 } });
  await assert.rejects(
    () => b.execute('mc.use', { via: 'held', gesture: 'fire', aim: { entityId: 71 } }, ctx),
    { code: 'POLICY_DENIED' },
  );

  // 4. FakeBodyAdapter mc.attack({ mode: 'ranged', radius: 24 })
  b.entities.push({ id: 72, name: 'skeleton', type: 'mob', pos: { x: 14.5, y: 64, z: 3.5 }, hp: 8 });
  const beforePos = { ...b.snapshot().pos };
  const rangedRes = await b.execute('mc.attack', { entityId: 72, mode: 'ranged', radius: 24, maxHits: 2 }, ctx);
  assert.equal(rangedRes.status, 'ok');
  assert.equal(rangedRes.modeUsed, 'ranged');
  assert.ok((rangedRes.shotsFired ?? 0) >= 1);
  assert.equal(b.snapshot().pos.x, beforePos.x, 'ranged attack should not walk into melee range');
});

