import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';
import { createMineflayerDriver } from '../../dist/body/mineflayer-driver.js';
import { PlacementVerifier } from '../../dist/body/placement-verifier.js';
import { Goals, GoalSet, NavigationEngine, NavigationMovements, TripMemory, routeSpec, StuckWatchdog } from '../../dist/body/navigation/index.js';
import { startMove, naturalScaffolds } from '../../dist/body/navigation/movements.js';
import { TripPlanner } from '../../dist/body/navigation/planner.js';
import { navigationGoal } from '../../dist/body/navigation/goals.js';
import { eligibleContinuousDry } from '../../dist/body/navigation/corridor.js';
import { scaffoldSupply, edgeBrake, checkBridge } from '../../dist/body/navigation/bridging.js';
import { BlockWritePolicy } from '../../dist/policy/block-write-policy.js';

const require=createRequire(import.meta.url), data=minecraftData('1.20.1');
const Block=require('prismarine-block')('1.20.1'), {Physics,PlayerState}=require('prismarine-physics');
const key=({x,y,z})=>[x,y,z].join(','), v=(x,y,z)=>new Vec3(x,y,z);
const wild={mode:'wilderness',allowParkour:false,allowPillar:false,maxDropDown:0,maxBreak:0};
const keys=['sneak','back','forward','left','right','jump','sprint'];
const overlaps=(p,b,h=.3)=>p.x+h>b.x && p.x-h<b.x+1 && p.z+h>b.z && p.z-h<b.z+1;
const immediate=()=>new Promise(resolve=>setImmediate(resolve));

test('ravine route composes parkour, bridge receipts and a pillar in one budget',async()=>{
  const w=new Crossing({gap:10,runway:4,start:-3,stock:[[36,'dirt',9]]});
  for (const u of [3,4]) w.set(w.p(u,63),'stone');
  for (let y=62;y<=65;y++) w.set(w.p(12,y),'stone');
  w.set(w.p(13,65),'stone');
  const terrain=w.body.terrain().cached();
  const goal=navigationGoal(Goals.stand(w.p(13,66)),terrain);
  const spec=routeSpec({mode:'wilderness',maxBreak:0,maxPlace:9,maxDropDown:0});
  const moves=new NavigationMovements({terrain,spec,goal,worldProfile:'local',dimension:'overworld',
    blockPolicy:w.body.blockPolicy,bridgeSupply:scaffoldSupply(w.host,naturalScaffolds),sprintAvailable:true});
  const timing={cpuMs:0,maxSliceMs:0,slices:0,searches:0,expanded:0,prefixes:0};
  const plan=await new TripPlanner({spec,timing,now:()=>performance.now(),guard(){}})
    .plan(startMove({x:-3,y:64,z:0,medium:'ground'},0,9),moves,goal);
  assert.equal(plan.kind,'goal',JSON.stringify({reason:plan.reason,expanded:timing.expanded}));
  const types=plan.path.map(e=>e.primitive);
  const hop=types.indexOf('parkour'), bridge=types.indexOf('BridgeAcross'), pillar=types.indexOf('PillarUp');
  assert.ok(hop>=0 && bridge>hop && pillar>bridge,JSON.stringify(types));
  assert.ok(plan.edits.placed<=9);
  for (let i=1;i<plan.path.length;i++) assert.equal(key(plan.path[i].from),key(plan.path[i-1]));
});

// Only the virtual server writes the physics world. The client chunk cache
// may show a successful placement immediately, even on a lost packet.
class Crossing {
  constructor({gap=3,dir=[1,0],stairs=false,stock=[[40,'dirt',4]],runway=0,start=0,maxSends=Math.max(4,gap)}={}) {
    Object.assign(this,{gap,dir,stairs,runway,maxSends,ms:0,server:new Map(),cache:new Map(),sends:[],equips:[],
      frames:[],phases:[],violations:[],confirmed:[],inputs:[],pending:null});
    const body=this.body=createMineflayerDriver({name:'local'});
    body.setEpoch(1);
    const bot=this.bot=new EventEmitter(), startPos=this.p(start,64).offset(.5,0,.5);
    const entity={yaw:0,pitch:0,eyeHeight:1.62,width:.6,height:1.8,onGround:true,effects:{}};
    for (const [field,initial] of [['position',startPos],['velocity',v(0,-.0784,0)]]) {
      let value=Object.freeze(initial);
      Object.defineProperty(entity,field,{get:()=>value,set:p=>{
        assert.ok(this.inPhysics,'non-physics '+field+' change');value=Object.freeze(p);
      }});
    }
    this.controls=Object.fromEntries(keys.map(k=>[k,false]));
    Object.assign(bot,{entity,registry:data,entities:{},version:'1.20.1',inventory:{slots:Array(46).fill(null)},
      food:20,game:{dimension:'overworld'},quickBarSlot:0,jumpTicks:0,jumpQueued:false,
      blockAt:p=>this.raw(p,this.cache),getControlState:k=>this.controls[k],
      setControlState:(k,b)=>{this.controls[k]=b;this.inputs.push({k,b,ms:this.ms,confirmed:this.confirmed.length});},
      clearControlStates:()=>{for(const k of keys)this.controls[k]=false;},
      lookAt:async point=>{const p=entity.position;entity.yaw=Math.atan2(p.x-point.x,p.z-point.z);
        entity.pitch=Math.atan2(point.y-p.y-entity.eyeHeight,Math.hypot(point.x-p.x,point.z-p.z));},
      setQuickBarSlot:n=>{bot.quickBarSlot=n;},
      equip:async item=>{
        const src=item.slot;
        this.equips.push({src,feet:entity.position.clone(),ms:this.ms});
        if (src>=36 && src<=44) bot.setQuickBarSlot(src-36);
        else {
          const dst=36+bot.quickBarSlot, old=bot.inventory.slots[dst];
          this.slot(src,old?.name,old?.count??0);this.slot(dst,item.name,item.count);
        }
      },
      _genericPlace:(support,normal,opts)=>this.send(support,normal,opts),
    });
    Object.defineProperty(bot,'heldItem',{get:()=>bot.inventory.slots[36+bot.quickBarSlot]});
    this.physicalWorld={getBlock:p=>this.raw(p,this.server)};
    bot.physics=Physics(data,this.physicalWorld);
    body.session={bot,writeGeneration:0,projectedDigs:new Set(),foregroundAnchors:[],navigationMemory:new TripMemory()};
    this.body.verifier=new PlacementVerifier(this.body,{timeoutMs:150});
    for(const [slot,name,count] of stock)this.slot(slot,name,count);
    this.abort=new AbortController();
    this.ctx={bot,epoch:1,stopGeneration:this.body.stopGeneration,signal:this.abort.signal,guard(){},wait:async x=>x,
      recordPhase:(name,ms)=>this.phases.push({name,ms})};
    this.host={...body._navigationHost(this.ctx),now:()=>this.ms,sleep:async ms=>{
      for(let i=0;i<ms;i+=50)this.tick();
    }};
    this.engine=new NavigationEngine(this.host);
    this.goal=Goals.stand(this.p(stairs?1:gap+1,stairs?65:64));
  }
  p(u,y) { return v(this.dir[0]*u,y,this.dir[1]*u); }
  projection(p) { return (p.x-.5)*this.dir[0]+(p.z-.5)*this.dir[1]; }
  raw(q,overrides) {
    const p=q.floored(), id=key(p), [dx,dz]=this.dir, u=p.x*dx+p.z*dz, side=-p.x*dz+p.z*dx;
    const bank=side===0 && (u>=-this.runway && u<=0 || !this.stairs && u>=this.gap+1 && u<=this.gap+3);
    const name=overrides.has(id)?overrides.get(id):p.y>=80||p.y<48||u< -this.runway-2||
      u>this.gap+5||Math.abs(side)>2 ? null : p.y<=61 || bank&&p.y<64?'bedrock':'air';
    if(name===null)return null;
    const b=Block.fromStateId(data.blocksByName[name].defaultState,0);b.position=p;return b;
  }
  set(p,name) {this.cache.set(key(p),name);this.server.set(key(p),name);}
  slot(slot,name,count,scope={}) {
    const item=count?{name,count,slot,type:data.itemsByName[name].id}:null;
    this.bot.inventory.slots[slot]=item;
    this.body.ledger.apply(this.bot,{windowId:0,slot,item:item?
      {present:true,itemId:item.type,itemCount:count}:{present:false}},false);
    this.body.emit('serverInventory',{epoch:this.body.epoch,seq:this.body.ledger.seq,...scope});
  }
  checkHold() {
    const r=this.pending;if(!r)return;
    const e=this.bot.entity;
    if (!this.controls.sneak || keys.some(k=>k!=='sneak' && this.controls[k]))
      this.violations.push('moving input during receipt wait: '+JSON.stringify(this.controls));
    if (!overlaps(e.position,r.oldSupport) || Math.abs(e.position.y-(r.oldSupport.y+1))>.01 || !e.onGround)
      this.violations.push('unsupported before dual confirmation: '+key(e.position));
  }
  tick() {
    this.ms+=50;this.checkHold();
    this.inPhysics=true;
    try {this.bot.physics.simulatePlayer(new PlayerState(this.bot,this.controls),this.physicalWorld).apply(this.bot);}
    finally {this.inPhysics=false;}
    const p=this.bot.entity.position;
    this.frames.push({p:p.clone(),confirmed:this.confirmed.length,controls:{...this.controls}});
    this.bot.emit('physicsTick');
    this.checkHold();
    this.onTick?.();
  }
  send(support,normal,opts) {
    const p=support.position.plus(normal), e=this.bot.entity;
    const r={p,material:this.bot.heldItem?.name,slot:36+this.bot.quickBarSlot,oldSupport:
      normal.y===1 ? this.p(0,63):support.position.clone(),support:support.position.clone(),normal:normal.clone(),
      delta:opts.delta.clone(),feet:e.position.clone(),confirmedBefore:this.confirmed.length};
    if (this.pending || this.sends.some(s=>key(s.p)===key(p)))this.violations.push('duplicate/in-flight packet');
    if (this.body.blockPolicy.isProtected({worldProfile:'local',dimension:'overworld',pos:p}) || this.goal.forbidsEdit?.(p))
      this.violations.push('protected write '+key(p));
    if (this.raw(p,this.cache)?.name!=='air')this.violations.push('write to non-air '+key(p));
    if (this.sends.length>=this.maxSends)this.violations.push('over budget');
    this.sends.push(r);this.pending=r;
    this.checkHold();
    if (!normal.y) {
      const face=support.position.plus(opts.delta), eye=e.position.offset(0,1.27,0);
      const facing=(eye.x-face.x)*normal.x+(eye.z-face.z)*normal.z;
      if (facing<=0 || !this.body.terrain().clearRay(eye,face.plus(normal.scaled(.0001))))
        this.violations.push('occluded or inward side face');
    }
    this.cache.set(key(p),r.material);
    this.bot.emit('blockUpdate',null,this.raw(p,this.cache)); // optimistic cache write
    this.delivering=immediate().then(async()=>{
      this.tick();
      if (this.inject) await this.inject(r);
      else {this.block(r);await immediate();this.tick();this.debit(r);}
    });
    return Promise.resolve(); // Sending is deliberately much faster than confirmation.
  }
  block(r,override={}) {
    const packet={epoch:1,dimension:'overworld',pos:r.p,state:r.material,...override};
    if(packet.epoch===1 && packet.dimension==='overworld' && key(r.p)===key(packet.pos) && r.material===packet.state){
      this.set(r.p,r.material);r.block=true;
    }
    this.body.emit('serverBlock',packet);this.pair(r);
  }
  debit(r,n=1) {
    this.slot(r.slot,r.material,this.body.ledger.item(r.slot).count-n);
    r.debit=n===1;this.pair(r);
  }
  pair(r) {
    if (!r.block || !r.debit || this.pending!==r)return;
    this.confirmed.push(key(r.p));this.pending=null;this.afterConfirm?.(r);
  }
  protect(p) { this.body.blockPolicy.addProtectedRegion({id:'test',worldProfile:'local',dimension:'overworld',min:p,max:p}); }
  async run(spec=wild) {
    const result=await this.engine.run(this.goal,spec,this.ctx);
    await this.delivering;return result;
  }
  candidates(tail=350) {
    const spec=routeSpec(wild), m=new NavigationMovements({terrain:this.body.terrain().cached(),spec,
      blockPolicy:this.body.blockPolicy,worldProfile:'local',dimension:'overworld',goal:this.goal,
      bridgeSupply:scaffoldSupply(this.host,naturalScaffolds),placeConfirmTailMs:tail});
    return [...m.neighbors(startMove(this.p(0,64),0,spec.maxPlace))].filter(e=>e?.primitive==='BridgeAcross'||e?.primitive==='StairBridge');
  }
}

function clean(w) {assert.deepEqual(w.violations,[]);}
function arrived(w,r,n) {
  clean(w);assert.equal(r.reached,true,JSON.stringify(r));assert.equal(r.effects,'confirmed');
  assert.equal(r.edits.placed,n);assert.equal(w.sends.length,n);assert.equal(w.confirmed.length,n);
  assert.equal(r.pendingWrite,null);
}

for (const [index,dir] of [[1,0],[0,1],[-1,0],[0,-1]].entries()) {
  const gap=index+1;
  test('physics + dual receipts: '+gap+'-cell cardinal bridge '+dir,async()=>{
    const w=new Crossing({gap,dir}), r=await w.run();
    arrived(w,r,gap);
    assert.equal(r.timing.searches,1,'matching inbound receipts must not invalidate the unified path');
    assert.deepEqual(w.sends.map(s=>key(s.p)),Array.from({length:gap},(_,i)=>key(w.p(i+1,63))));
    assert.ok(w.sends.every(s=>s.normal.y===0 && overlaps(s.feet,s.oldSupport)));
    assert.deepEqual(w.sends.map(s=>s.confirmedBefore),Array.from({length:gap},(_,i)=>i));
    assert.ok(w.frames.some(f=>f.controls.back && f.controls.sneak),'back up crouched');
    const samples=w.phases.filter(p=>p.name==='place_confirm_ms').map(p=>p.ms);
    assert.equal(samples.length,gap);assert.ok(samples.every(ms=>ms>=100));
    assert.equal(w.engine.memory.placeConfirmTailMs,Math.max(...samples));
  });
}

test('StairBridge retracts onto old support for cap top-face; jump only after both receipts',async()=>{
  const w=new Crossing({stairs:true}), r=await w.run();
  arrived(w,r,2);
  const [base,cap]=w.sends;
  assert.equal(key(base.p),key(w.p(1,63)));assert.equal(key(cap.p),key(w.p(1,64)));
  assert.equal(key(cap.support),key(base.p));assert.equal(key(cap.normal),'0,1,0');
  assert.ok(w.projection(base.feet)>.5 && w.projection(cap.feet)<=.2,'body clears the new cap');
  assert.ok(!w.inputs.some(i=>i.k==='jump' && i.b && i.confirmed<2));
  assert.ok(w.frames.some(f=>f.confirmed===2 && f.p.y>64.6));
});
test('reject stair lacking cap headroom before placing base',async()=>{
  const w=new Crossing({stairs:true});w.set(w.p(1,66),'bedrock');
  // The roof must not double as a PillarExit from the approach column.
  w.protect(w.p(0,64));
  assert.equal((await w.run()).reached,false);assert.deepEqual(w.sends,[]);
});

test('a unified crossing prices every receipt but expands to one placement per step',()=>{
  const w=new Crossing(), find=ms=>w.candidates(ms).find(e=>e.primitive==='BridgeAcross' && key(e.outlet)===key(w.p(4,64)));
  const fast=find(100), slow=find(1100);
  assert.ok(fast && slow,'same full three-cell crossing');
  assert.equal(fast.toPlace.length,3);assert.equal(eligibleContinuousDry(fast,3),false);
  assert.ok(Math.abs(slow.cost-fast.cost-3000)<1e-6);
  assert.deepEqual(fast.sequence.map(e=>e.toPlace.length),[1,1,1,0]);
  const stair=new Crossing({stairs:true}).candidates().find(e=>e.primitive==='StairBridge');
  assert.ok(stair);assert.deepEqual(stair.sequence.map(e=>e.toPlace.length),[1,1]);
  assert.equal(eligibleContinuousDry(stair,3),false);
});
test('whole crossing must fit one concrete material; real inventory swap confirmed before edge approach',async()=>{
  const bad=new Crossing({stock:[[36,'dirt',2],[39,'stone',2]]});
  assert.equal((await bad.run()).reached,false);assert.deepEqual(bad.sends,[]);
  const w=new Crossing({stock:[[36,'dirt',2],[17,'stone',3]]}), r=await w.run();
  arrived(w,r,3);
  assert.deepEqual(w.sends.map(s=>s.material),['stone','stone','stone']);assert.equal(w.body.authoritativeCount('dirt'),2);
  assert.equal(w.equips[0].src,17);assert.ok(w.projection(w.equips[0].feet)<=.19);
  assert.ok(w.inputs.filter(i=>i.b && (i.k==='back' || i.k==='forward')).every(i=>i.ms>=w.equips[0].ms));
});
test('optimistic stack count cannot fund crossing',async()=>{
  const w=new Crossing({stock:[[40,'dirt',2]]});
  w.bot.inventory.slots[40].count=5;
  assert.equal((await w.run()).reached,false);assert.deepEqual(w.sends,[]);
});

test('safe never places; wilderness honors an available zero-edit parkour crossing',async()=>{
  const denied=new Crossing();assert.equal((await denied.run({...wild,mode:'safe',maxPlace:4})).reached,false);
  assert.deepEqual(denied.sends,[]);
  const w=new Crossing({gap:1,runway:4,start:-1});
  arrived(w,await w.run({...wild,allowParkour:true,maxDropDown:3}),0);
  assert.ok(w.inputs.some(i=>i.k==='jump'&&i.b));
});

test('no partial investment outside remaining budget, even with excess supply or maxPlace override',async()=>{
  for(const [gap,limit] of [[3,2],[10,9]]){
    const w=new Crossing({gap,stock:[[40,'stone',20]]});
    assert.equal((await w.run({...wild,maxPlace:limit})).reached,false);
    assert.deepEqual(w.sends,[]);
  }
});

test('unloaded depth and non-air gap veto crossing while lava or void below is priced and bridgeable',async()=>{
  const dryBase=new Crossing({stock:[[40,'dirt',4]]}).candidates().find(e=>e.primitive==='BridgeAcross');
  assert.ok(dryBase);
  for (const risk of ['lava','void']){
    const w=new Crossing({stock:[[40,'dirt',4],[20,'water_bucket',1]]}), p=w.p(2,63);
    if(risk==='lava')w.set(p.offset(0,-1,0),'lava');
    if(risk==='void')for(let y=24;y<63;y++)w.set(w.p(2,y),'air');
    const cand=w.candidates().find(e=>e.primitive==='BridgeAcross');
    assert.ok(cand,risk+' below gap should produce BridgeAcross candidate');
    assert.ok(cand.cost>dryBase.cost,risk+' risk should increase bridge cost');
  }
  for (const mode of ['unloaded','water','grass','lava_in_cell']){
    const w=new Crossing({stock:[[40,'dirt',4],[20,'water_bucket',1]]}), p=w.p(2,63);
    if(mode==='unloaded')w.set(p.offset(0,-1,0),null);
    if(mode==='water'||mode==='grass')w.set(p,mode);
    if(mode==='lava_in_cell')w.set(p,'lava');
    assert.deepEqual(w.candidates().filter(e=>e.primitive==='BridgeAcross'),[],mode);
    assert.equal((await w.run()).reached,false,mode);assert.deepEqual(w.sends,[],mode);
  }
});

test('protected and goal-forbidden intermediate cells veto before investment, also at dispatch',async()=>{
  for(const late of [false,true])for(const byGoal of [false,true]){
    const w=new Crossing(), p=w.p(2,63);
    const deny=()=>{ if (byGoal) forbidden=true;else w.protect(p); };
    let forbidden=false,prepared=0;
    w.goal.forbidsEdit=q=>forbidden && key(q)===key(p);
    if (late) {
      const aim=w.bot.lookAt;
      w.bot.lookAt=async point=>{
        await aim(point);
        if (Math.abs(point.x-1)<1e-5 && point.y>=63 && point.y<64) {prepared++;deny();}
      };
    } else deny();
    const r=await w.run();assert.equal(r.reached,false);
    if (late) assert.ok(prepared>0,'revoked during the final aim at the old support face');
    assert.deepEqual(w.sends,[],JSON.stringify({late,byGoal}));clean(w);
  }
});
test('removed far bank after first confirmed cell stops the remaining crossing',async()=>{
  const w=new Crossing();
  w.afterConfirm=()=>{for(let x=w.gap+1;x<=w.gap+3;x++){
    const p=w.p(x,63);w.set(p,null);w.body.emit('serverBlock',{epoch:1,dimension:'overworld',pos:p,state:'air'});
  }};
  const r=await w.run();clean(w);assert.equal(r.reached,false);assert.equal(r.edits.placed,1);
  assert.deepEqual(w.confirmed,[key(w.p(1,63))]);assert.equal(w.sends.length,1);assert.equal(r.pendingWrite,null);
});

for(const mode of ['optimistic_only','no_inventory','no_block','wrong_epoch','wrong_dimension','wrong_cell','wrong_state','wrong_debit']){
  test('ambiguous second bridge cell latches trip on old support: '+mode,async()=>{
    const w=new Crossing();
    w.inject=async r=>{
      if(w.sends.length===1){w.block(r);w.debit(r);return;}
      if(mode==='no_inventory'||mode==='wrong_debit')w.block(r);
      if(['wrong_epoch','wrong_dimension','wrong_state','wrong_cell'].includes(mode))
        w.block(r,mode==='wrong_epoch'?{epoch:2}:mode==='wrong_dimension'?{dimension:'the_nether'}:
          mode==='wrong_state'?{state:'stone'}:{pos:r.p.offset(0,1,0)});
      if(!['optimistic_only','no_inventory'].includes(mode))w.debit(r,mode==='wrong_debit'?2:1);
      // Longer than the watchdog's 3 x 500ms recovery threshold; the client
      // cache already contains the target but may never become authoritative.
      for(let i=0;i<35;i++)w.tick();
    };
    const r=await w.run();
    assert.equal(r.reached,false);assert.equal(r.reason,'unconfirmed_edit');assert.equal(r.partial,true);assert.equal(r.effects,'unknown');
    assert.equal(r.edits.placed,1);assert.equal(key(r.pendingWrite.pos),key(w.p(2,63)));
    assert.equal(w.sends.length,2);assert.deepEqual(w.confirmed,[key(w.p(1,63))]);
    assert.deepEqual(r.confirmedBridgeCells.map(key),w.confirmed);assert.equal(r.pendingWrite.dimension,'overworld');clean(w);
    assert.equal(w.controls.sneak,true);
    const stranded=w.sends[1];
    if(!stranded.block)w.block(stranded);
    if(!stranded.debit&&mode!=='wrong_debit')w.debit(stranded);
    await immediate();
    for(let i=0;i<10;i++)w.tick();
    assert.equal(w.sends.length,2);assert.equal(r.edits.placed,1);assert.ok(w.controls.sneak);
    assert.ok(keys.filter(k=>k!=='sneak').every(k=>!w.controls[k]));
    assert.ok(overlaps(w.bot.entity.position,stranded.oldSupport));clean(w);
  });
}

test('receipt arrival order is irrelevant; first receipt alone never triggers movement',async()=>{
  const w=new Crossing();
  w.inject=async r=>{
    w.debit(r);await immediate();
    for(let i=0;i<8;i++)w.tick();
    w.block(r);
  };
  arrived(w,await w.run(),3);
});
test('stopGeneration and abort during approach send nothing; abort after dispatch preserves unknown coordinate',async()=>{
  for(const cancel of ['generation','signal']){
    const w=new Crossing();let cancelled=false;
    w.onTick=()=>{
      if(!w.frames.at(-1).controls.back)return;
      cancelled=true;w.onTick=null;
      if(cancel==='signal')w.abort.abort();else w.body.setStopGeneration(w.ctx.stopGeneration+1);
    };
    const r=await w.run();assert.ok(cancelled);assert.equal(r.reason,'interrupted');assert.deepEqual(w.sends,[]);clean(w);
  }
  const w=new Crossing();w.inject=()=>w.abort.abort();
  const r=await w.run();
  assert.equal(r.reason,'unconfirmed_edit');assert.equal(r.effects,'unknown');assert.equal(r.edits.placed,0);
  assert.equal(w.sends.length,1);assert.equal(key(r.pendingWrite.pos),key(w.p(1,63)));assert.ok(w.controls.sneak);clean(w);
});

test('stopping envelope rejects outward or sideways inertia even with centre currently supported',()=>{
  const w=new Crossing({gap:1}), m=w.candidates().find(e=>e.primitive==='BridgeAcross').bridge;
  const entity=(x,z,vx,vz,yaw=Math.PI/2)=>({...w.bot.entity,position:v(x,64,z),velocity:v(vx,-.0784,vz),yaw});
  const t=w.body.terrain();
  assert.equal(edgeBrake(t,m,entity(.90,.5,0,0)).visible,false,'old support occludes its own outward face');
  assert.ok(edgeBrake(t,m,entity(1.04,.5,0,0)).ready);
  assert.equal(edgeBrake(t,m,entity(.99,.5,.09,0)).safe,false);
  assert.equal(edgeBrake(t,m,entity(1.04,.99,0,.09)).safe,false);
  assert.equal(edgeBrake(t,m,entity(1.04,.5,0,0,0),{nextBack:true}).safe,false);
  // Check the passive tail with an independent unassisted player: even if
  // sneak clipping were unavailable and the requested block never appeared.
  const player=new PlayerState(w.bot,{...w.controls,sneak:false});
  player.pos=v(1.02,64,.5);player.vel=v(.025,-.0784,0);
  assert.ok(edgeBrake(t,m,entity(player.pos.x,player.pos.z,player.vel.x,0)).safe);
  for(let i=0;i<16;i++){
    w.bot.physics.simulatePlayer(player,w.physicalWorld);
    for(const dx of [-.19,.19])for(const dz of [-.19,.19])
      assert.ok(overlaps(player.pos.offset(dx,0,dz),m.support),'coasting footprint left the old support');
    assert.equal(player.pos.y,64);
  }
});

test('watchdog resets its recovery window while a receipt is pending, even after a forced correction',()=>{
  let ms=0,pending=false;
  const watchdog=new StuckWatchdog({now:()=>ms,pendingWrite:()=>pending});
  const p=v(.5,64,.5), goal=v(1.5,64,.5);
  assert.equal(watchdog.sample(p,true,goal),false);
  ms=1000;assert.equal(watchdog.sample(p,true,goal),false);
  pending=true;watchdog.pullback();ms=5000;assert.equal(watchdog.sample(p,true,goal),false);
  pending=false;assert.equal(watchdog.sample(p,true,goal),false);
});

test('two crossings that exceed the trip budget do not send the first placement',async()=>{
  const w=new Crossing({gap:3,stock:[[36,'dirt',12]]});
  // A three-cell crossing, a one-block island, then two more cells to safety.
  for(const u of [5,6])w.set(w.p(u,63),'air');
  for(const u of [7,8])w.set(w.p(u,63),'bedrock');
  w.goal=Goals.stand(w.p(7,64));
  const r=await w.run({...wild,maxPlace:4});
  clean(w);assert.equal(r.reached,false);assert.equal(r.edits.placed,0);
  assert.deepEqual(w.sends,[]);assert.deepEqual(w.confirmed,[]);
  assert.equal(w.body.authoritativeCount('dirt'),12);
});

test('missing cap receipt leaves the stair base accounted for; the step-up never launches',async()=>{
  const w=new Crossing({stairs:true});w.inject=r=>{
    w.debit(r);if(r.normal.y===0)w.block(r);
  };
  const r=await w.run();clean(w);
  assert.equal(r.reason,'unconfirmed_edit');assert.equal(r.effects,'unknown');assert.equal(r.edits.placed,1);
  assert.equal(key(r.pendingWrite.pos),key(w.p(1,64)));assert.equal(w.sends.length,2);
  assert.ok(w.frames.every(f=>f.p.y===64 && !f.controls.jump));
  assert.ok(overlaps(w.bot.entity.position,w.p(0,63)));assert.ok(w.controls.sneak);
});

for(const [label,foreign] of [['dimension',{dimension:'the_nether'}],['epoch',{epoch:2}]]) {
  test('shared ledger changes from another '+label+' never witness a placement debit',async()=>{
    for (const lateBlock of [false,true]) {
      const w=new Crossing({gap:1}), here={epoch:1,dimension:'overworld'};
      let qty;
      w.inject=r=>{
        qty=w.body.authoritativeCount(r.material);
        w.slot(r.slot,r.material,qty,here);          // recent, scoped, but no debit
        w.slot(r.slot,r.material,qty-1,foreign);    // right delta, wrong world
        if (!lateBlock)w.block(r);
      };
      const result=await w.run(), sent=w.sends[0], cell=key(sent.p);
      assert.equal(result.reason,'unconfirmed_edit');assert.equal(result.effects,'unknown');
      assert.equal(result.reached,false);assert.equal(result.edits.placed,0);assert.equal(key(result.pendingWrite.pos),cell);
      assert.ok(w.body.verifier.uncertainCells.has(cell));clean(w);

      w.block(sent); // a late/repeated valid block cannot borrow the unrelated debit
      assert.ok(w.body.verifier.uncertainCells.has(cell));
      w.slot(sent.slot,sent.material,qty-1,foreign);
      assert.ok(w.body.verifier.uncertainCells.has(cell));
      w.slot(sent.slot,sent.material,qty-1,here); // freshly observed in the correct inventory stream
      assert.ok(!w.body.verifier.uncertainCells.has(cell));
      await immediate();w.tick();clean(w);
      assert.deepEqual(w.sends,[sent]);assert.equal(result.edits.placed,0);
      assert.ok(w.controls.sneak && overlaps(w.bot.entity.position,sent.oldSupport));
    }
  });
}

test('edge brake rejects grounded flag with upward velocity before the coast becomes airborne',()=>{
  const w=new Crossing({gap:1}), m=w.candidates().find(e=>e.primitive==='BridgeAcross').bridge;
  const player=new PlayerState(w.bot,{...w.controls,sneak:true});
  player.pos=v(.91,64,.5);player.vel=v(.08,.42,0);player.onGround=true;
  const initial={...w.bot.entity,position:player.pos.clone(),velocity:player.vel.clone(),onGround:true};
  let lostSupport=false;
  for(let tick=0;tick<30;tick++){
    w.bot.physics.simulatePlayer(player,w.physicalWorld);
    if (!overlaps(player.pos,m.support))lostSupport=true;
  }
  assert.ok(lostSupport,'passive airborne coast leaves support while target is still air');
  assert.equal(edgeBrake(w.body.terrain(),m,initial).safe,false);
});

test('an external receipt reopens the decision after the stair base, without buying its cap',async()=>{
  const w=new Crossing({stairs:true}), side=v(0,64,1), floor=side.offset(0,-1,0);
  w.goal=new GoalSet({kind:'point',targets:[{id:'stair',ref:w.p(1,65)},{id:'side',ref:side}],
    constraints:{forbidsEdit:p=>key(p)===key(floor)}}); // only the player may add this floor
  w.afterConfirm=()=>{
    w.set(floor,'stone');w.body.emit('serverBlock',{epoch:1,dimension:'overworld',pos:floor,state:'stone'});
  };
  const r=await w.run();arrived(w,r,1);
  assert.equal(key(w.sends[0].p),key(w.p(1,63)));assert.deepEqual(r.coveredIds,['side']);
  assert.equal(r.stage,'unified');assert.ok(r.timing.searches>=2);
  assert.equal(key(w.bot.entity.position.floored()),key(side));
});

test('small earlier stack cannot displace the exact sufficient scaffold selected for the crossing',async()=>{
  for (const source of [36,40,21]){
    const w=new Crossing({stock:[[17,'dirt',1],[source,'dirt',4]]});
    const r=await w.run();arrived(w,r,3);
    assert.equal(w.body.ledger.item(17).count,1);
    assert.equal(w.body.authoritativeCount('dirt'),2);
    assert.ok(w.equips.every(e=>e.src!==17),'short stack must never be selected');
    if(source===36)assert.deepEqual(w.equips,[],'already holding enough for the whole crossing');
    else {
      assert.equal(w.equips[0].src,source);
      assert.ok(w.projection(w.equips[0].feet)<=.19,'select exact stack before moving');
    }
  }
});

test('an interactive old support never releases sneak after an ambiguous dispatch, even between physics ticks',async()=>{
  const w=new Crossing({gap:1}), support=w.p(0,63);
  w.set(support,'crafting_table');
  const drops=[], bot=w.bot, set=bot.setControlState, clear=bot.clearControlStates;
  bot.setControlState=(name,on)=>{
    if (w.sends.length && name==='sneak' && !on && w.controls.sneak)drops.push('setControlState');
    set(name,on);
  };
  bot.clearControlStates=()=>{
    if(w.sends.length && w.controls.sneak)drops.push('clearControlStates');
    clear();
  };
  w.inject=()=>{}; // placement promise resolves, but neither receipt arrives
  const r=await w.run();clean(w);
  assert.equal(r.reason,'unconfirmed_edit');assert.equal(r.effects,'unknown');assert.equal(w.sends.length,1);
  assert.equal(key(w.sends[0].support),key(support));
  w.block(w.sends[0]);w.debit(w.sends[0]);await immediate();w.tick();
  assert.deepEqual(drops,[]);assert.ok(w.controls.sneak && overlaps(bot.entity.position,support));
});

test('single 5-block segment and 10-block chained bridgehead crossing both succeed in one search',async()=>{
  const w5=new Crossing({gap:5,stock:[[40,'stone',8]]});
  arrived(w5,await w5.run({...wild,maxPlace:20}),5);
  const w10=new Crossing({gap:10,stock:[[40,'stone',12]]});
  const r10=await w10.run({...wild,maxPlace:12});
  arrived(w10,r10,10);
  assert.equal(r10.timing.searches,1);
});

test('scaffoldSupply permits ledger-agreed slots despite inventoryStateStale while blocking open windows or cursor items',()=>{
  const slot=40;
  const slots=Array(46).fill(null);
  slots[slot]={name:'dirt',count:6,slot};
  const ledgerItem={name:'dirt',count:6,slot};
  const makeCtx=({stale=false,currentWindow=null,selectedItem=null}={})=>({
    bot:{
      quickBarSlot:4,
      heldItem:slots[slot],
      currentWindow,
      inventory:{slots,selectedItem},
    },
    body:{
      authoritativeCount:name=>name==='dirt'?6:0,
      ledger:{inventoryStateStale:stale,item:s=>s===slot?ledgerItem:null},
    },
  });
  const ok=scaffoldSupply(makeCtx({stale:true}),naturalScaffolds);
  assert.equal(ok.length,1);
  assert.equal(ok[0].count,6);
  assert.deepEqual(scaffoldSupply(makeCtx({currentWindow:{id:1}}),naturalScaffolds),[]);
  assert.deepEqual(scaffoldSupply(makeCtx({selectedItem:{name:'dirt',count:1}}),naturalScaffolds),[]);
});

test('W3-N RED/GREEN | BlockWritePolicy allowReplaceable authorizes pillar into grass/snow while bridgeStep keeps air strict and attributes changed',async()=>{
  const policy=new BlockWritePolicy({requireAuthorizedZones:true});
  const q={worldProfile:'local',dimension:'overworld',pos:{x:0,y:64,z:0}};
  policy.addAuthorizedZone({...q,id:'pad',min:{x:-2,y:63,z:-2},max:{x:4,y:66,z:4},allowPlace:true,allowDig:true});
  assert.equal(policy.canEditForNavigation({...q,action:'place',isTargetEmpty:false,isTargetReplaceable:true,allowReplaceable:true}).allowed,true);
  assert.equal(policy.canEditForNavigation({...q,action:'place',isTargetEmpty:false,isTargetReplaceable:false,allowReplaceable:true}).allowed,false);
  assert.equal(policy.checkWrite({...q,action:'place',isTargetEmpty:false,isTargetReplaceable:true,allowReplaceable:true}).allowed,true);
  assert.equal(policy.checkWrite({...q,action:'place',isTargetEmpty:false,isTargetReplaceable:true,allowReplaceable:false}).allowed,false);
  for (const cover of ['grass','snow']) {
    const pw=new Crossing({gap:0,stock:[[36,'dirt',1]]});
    pw.host.blockPolicy=pw.body.blockPolicy=policy;
    pw.set(pw.p(0,64),cover);
    pw.goal=Goals.stand(pw.p(0,65));
    pw.body.preparePlacement=async(packet,ctx)=>{
      ctx.guard(); pw.bot.setControlState('jump',true);
      for (let i=0;i<10 && pw.bot.entity.position.y<packet.pos.y+1;i++) await pw.host.sleep(50);
      return ()=>pw.bot.setControlState('jump',false);
    };
    pw.body.placementInput=null;
    pw.body.sendPlacement=packet=>{
      const p=packet.pos, mat=packet.block, slot=36+pw.bot.quickBarSlot;
      pw.sends.push({p,material:mat,slot});
      pw.set(p,mat);
      pw.body.emit('serverBlock',{epoch:1,dimension:'overworld',pos:p,state:mat,stateId:pw.body.terrain().describe(mat).stateId,properties:{}});
      pw.slot(slot,mat,pw.body.ledger.item(slot).count-1);
    };
    const pRes=await pw.run({...wild,maxPlace:1,allowPillar:true});
    assert.equal(pRes.reached,true,`${cover}: ${JSON.stringify(pRes)}`);
    assert.deepEqual([pRes.effects,pRes.edits.placed,pRes.edits.broken],['confirmed',1,0]);
  }
  policy.addProtectedRegion({...q,id:'prot',min:q.pos,max:q.pos});
  assert.equal(policy.canEditForNavigation({...q,action:'place',isTargetEmpty:false,isTargetReplaceable:true,allowReplaceable:true}).allowed,false);

  // bridgeStep encountering grass-occupied bridge cell fails cleanly with 'changed' (NOT 'zone_denied'), and checkBridge still rejects grass
  const bw=new Crossing({gap:1,stock:[[36,'dirt',4]]});
  const grassCell=bw.p(1,63);
  const origLookAt=bw.bot.lookAt;
  bw.bot.lookAt=async pt=>{
    await origLookAt(pt);
    bw.set(grassCell,'grass');
    bw.body.emit('serverBlock',{epoch:1,dimension:'overworld',pos:grassCell,state:'grass',stateId:bw.body.terrain().describe('grass').stateId,properties:{}});
  };
  const bRes=await bw.run({...wild,maxPlace:4});
  assert.equal(bRes.reached,false);
  assert.equal(bRes.reason,'changed','grass-occupied bridge cell must fail as changed, not zone_denied');
  assert.equal(checkBridge(bw.engine.host.terrain ? new NavigationMovements({terrain:bw.body.terrain().cached(),spec:routeSpec(wild),blockPolicy:bw.body.blockPolicy,worldProfile:'local',dimension:'overworld',goal:bw.goal,bridgeSupply:[{material:'dirt',slot:36,count:4,held:true}]}) : null,
    {primitive:'BridgeAcross',from:bw.p(0,64),dx:1,dz:0,support:bw.p(0,63),cells:[grassCell],top:bw.p(1,64),outlet:bw.p(2,64),stage:'side'},4),null);
});
