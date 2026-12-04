import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';
import { FallWaterReflex } from '../../dist/body/reflex/fall-water.js';
import { MineflayerFallWater, readDimensionTypes } from '../../dist/body/reflex/mineflayer-fall-water.js';
import { createMineflayerDriver } from '../../dist/body/mineflayer-driver.js';
import { AutonomyStack, StopLatch } from '../../dist/body/autonomy-stack.js';
import { BodyPort } from '../../dist/body/body-port.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { ActionArbiter } from '../../dist/daemon/action-arbiter.js';
import { BlockWritePolicy } from '../../dist/policy/block-write-policy.js';
import { TerrainView, NavigationMovements, routeSpec } from '../../dist/body/navigation/index.js';
import { startMove } from '../../dist/body/navigation/movements.js';

const require = createRequire(import.meta.url);
const { Physics, PlayerState } = require('prismarine-physics');
const Block = require('prismarine-block')('1.20.1'), data = minecraftData('1.20.1');
const v = (x,y,z) => new Vec3(x,y,z), key = p => [p.x,p.y,p.z].join(',');
const floor = p => v(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
const epoch = 7, tickMs = 50, eyeHeight = 1.62, eps = 1e-6;
const xyz = ({x,y,z}) => ({x,y,z});
const blockId = (name,props) => props ? Block.fromProperties(name,{
  ...Block.fromStateId(data.blocksByName[name].defaultState,0).getProperties(), ...props
},0).stateId : data.blocksByName[name].defaultState;

// A loaded one- or two-cell cup. Floor and rim are physical blocks, including
// for client collisions; the two-cell case also schedules spread/drain ticks.
class World {
  constructor() { this.ids = new Map(); this.blocks = new Map(); }
  getBlock = p => {
    const pos = floor(p), k = key(pos);
    if (!this.blocks.has(k)) {
      const id = this.ids.has(k) ? this.ids.get(k) : data.blocksByName[!this.void && pos.y < 1 ? 'stone' : 'air'].defaultState;
      this.blocks.set(k, id === null ? null : Object.assign(Block.fromStateId(id,0),{ position:pos }));
    }
    return this.blocks.get(k);
  };
  set(p,name,props) {
    this.ids.set(key(p), name === null ? null : blockId(name,props));
    this.blocks.delete(key(p));
  }
}

// Uplink preserves TCP order despite variable latency. Independent clientbound
// block/slot receipts can be delayed, suppressed or injected out of order.
class PacketQueue {
  constructor(rtt,jitter,seed) {
    Object.assign(this,{rtt,jitter,seed});
    this.up = []; this.down = []; this.lastUp = -Infinity;
  }
  noise(seq) {
    const n = Math.imul(this.seed + seq, 0x45d9f3b) >>> 0;
    return ((n ^ (n >>> 16)) >>> 0) / 0x100000000;
  }
  send(at,msg) {
    const latency = Math.max(0, this.rtt * .6 + this.jitter * (2*this.noise(this.upCount ?? 0)-1));
    this.upCount = (this.upCount ?? 0)+1;
    this.lastUp = Math.max(this.lastUp, at + latency);
    this.up.push({at:this.lastUp,msg});
  }
  receipt(at,fn,delay=0) {
    const n = this.downCount = (this.downCount ?? 0)+1;
    this.down.push({at:at + Math.max(0,this.rtt*.4 + this.jitter*(2*this.noise(n+500)-1)) + delay,fn});
  }
  deliver(at) {
    this.down.sort((a,b)=>a.at-b.at);
    while (this.down.length && this.down[0].at <= at+eps) this.down.shift().fn();
  }
}

// Independent server-side bucket ray. Fluids are ignored by a filled bucket;
// only the original level-zero surface can be taken by an empty bucket.
function trace(world,feet,look,sourceOnly) {
  const eye = feet.offset(0,eyeHeight,0);
  for (let i=0;i<=512;i++) {
    const p = eye.plus(look.scaled(4*i/512)), b = world.getBlock(p);
    if (!b) return null;
    if (sourceOnly && b.name === 'water' && Number(b.getProperties().level) === 0 && p.y-b.position.y<=8/9) return b.position;
    const rel=p.minus(b.position);
    if (b.shapes.some(([x0,y0,z0,x1,y1,z1])=>rel.x>=x0 && rel.x<=x1 && rel.y>=y0 &&
        rel.y<=y1 && rel.z>=z0 && rel.z<=z1)) {
      // Sampling may be exactly on the open side of the top face at max reach.
      return (!sourceOnly && look.y < 0 && rel.y >= .99) ? b.position.offset(0,1,0) : null;
    }
  }
  // The face exactly at the four-block endpoint belongs to the air voxel.
  const end = eye.plus(look.scaled(4));
  if (!sourceOnly && look.y<0 && Math.abs(end.y-Math.round(end.y))<eps &&
      world.getBlock(end.offset(0,-eps,0))?.boundingBox === 'block') return floor(end);
  return null;
}

const defaults = {height:16,tps:20,rtt:0,jitter:0,phase:0,seed:19,inventory:'held',
  dimension:'overworld',ultrawarm:false,terrain:'stone',motion:'fall',policy:'allow'};

class Trial {
  constructor(options,enabled) {
    this.o={...defaults,...options}; const o=this.o;
    this.enabled=enabled;
    this.ref=new FallWaterReflex();
    this.client=new World(); this.server=new World();
    this.policy=new BlockWritePolicy();
    this.net=new PacketQueue(o.rtt,o.jitter,o.seed);
    this.period=1000/o.tps; this.nextServer=o.phase; this.now=0;
    this.inputs=[]; this.uses=[]; this.reports=[]; this.received=[]; this.fluidChanges=[];
    this.hp=this.clientHp=20; this.fallDistance=0; this.grounded=0;
    const drift=o.motion==='knockback';
    this.at=v(drift?1:0,1,0);
    const pos=v(drift?-.27:.5,1+o.height,drift?.05:.5);
    this.platform=floor(pos).offset(0,-1,0);
    for (const w of [this.client,this.server]) {
      for (const [dx,dz] of [[-1,0],[1,0],[0,-1],[0,1]]) w.set(this.at.offset(dx,0,dz),'stone');
      if (o.terrain==='void') w.void=true;
      else if (o.terrain==='deepWater') {
        for(let y=0;y<3;y++) w.set(this.at.offset(0,-y,0),'water',{level:0});
      } else if (o.terrain==='spillCup') {
        this.spill=this.at.offset(1,0,0); w.set(this.spill,'air');
        for(const [dx,dz] of [[1,0],[0,1],[0,-1]]) w.set(this.spill.offset(dx,0,dz),'stone');
      } else if (o.terrain==='lavaAdjacent') w.set(this.at.offset(1,0,0),'lava');
      else if (o.terrain==='unloaded') w.set(this.at.offset(1,0,0),null);
      else if (o.terrain==='uncontained') w.set(this.at.offset(1,0,0),'air');
      else if (o.terrain==='waterlogged') w.set(this.at.offset(0,-1,0),'mangrove_roots',{waterlogged:true});
      else w.set(this.at.offset(0,-1,0),o.terrain);
      if (o.motion!=='jump') w.set(this.platform,'stone');
    }
    const scope={worldProfile:'local',dimension:o.dimension};
    if (o.policy==='protected') this.policy.addProtectedRegion({...scope,id:'house',min:this.at,max:this.at});
    if (o.policy==='protectedSpill') this.policy.addProtectedRegion({...scope,id:'garden',min:this.spill,max:this.spill});
    if (o.policy==='noScoop') this.policy.addAuthorizedZone({...scope,id:'no-dig',min:this.at,max:this.at,allowDig:false});
    const slots={held:36,hotbar:39,main:12};
    this.serverSlots=new Map(); this.clientSlots=new Map();
    if (o.inventory in slots) for (const inv of [this.serverSlots,this.clientSlots]) inv.set(slots[o.inventory],'water_bucket');
    this.clientSlot=this.serverSlot=36;
    this.bot={version:'1.20.1',inventory:{slots:[]},jumpTicks:0,jumpQueued:false,entity:{
      position:pos,velocity:v(0,-.0784,0),onGround:true,isInWater:false,effects:{},yaw:0,pitch:0
    }};
    this.physics=Physics(data,this.client);
    this.control=Object.fromEntries(['forward','back','left','right','jump','sneak','sprint'].map(k=>[k,false]));
    this.serverPose=pos.clone(); this.look=v(0,0,-1); this.contact=false;
    this.io={
      blockAt:this.client.getBlock,
      canWrite:(pos,kind)=>this.permitted(pos,kind),
      prepare:({slot})=>{
        if(slot!==this.clientSlot) {
          if(slot<36) this.send({type:'swap',slot,to:this.clientSlot});
          else { this.clientSlot=slot; this.send({type:'select',slot}); }
        }
      },
      use:({kind,cell,aim,slot})=>{
        // Only transport: never consult or duplicate the controller's admission
        // decision here. The server assertions below deliberately reject bad uses.
        const e=this.bot.entity;
        const direction=v(aim.x,aim.y,aim.z).minus(e.position.offset(0,eyeHeight,0)).normalize();
        this.send({type:'look',direction});
        this.movement();
        this.send({type:'use',kind,cell,slot});
        return 'sent';
      }
    };
  }
  permitted(pos,kind) {
    return this.policy.checkWrite({worldProfile:'local',dimension:this.o.dimension,pos,
      action:kind==='pour'?'place':'dig',isTargetEmpty:kind==='pour'}).allowed;
  }
  send(packet) { this.inputs.push({...packet,at:this.now}); this.net.send(this.now,packet); }
  movement() {
    const e=this.bot.entity;
    this.send({type:'movement',pos:e.position.clone(),onGround:e.onGround,tick:this.now});
  }
  slotReceipt(at,slot,name,kind,delay=0) {
    const o=this.o, fault=o.fault;
    if (kind==='scoop' && fault==='missingScoopSlot' || kind==='pour' && fault==='missingPourSlot') return;
    this.net.receipt(at,()=>{
      this.clientSlots.set(slot,name);
      if (kind==='pour' && fault==='wrongSlot') {
        this.ref.serverSlot({epoch,slot:slot+1,name,count:1});
        this.ref.serverSlot({epoch:epoch-1,slot,name,count:1});
        return;
      }
      this.ref.serverSlot({epoch,slot,name,count:name?1:0});
      this.received.push(kind+'Slot');
      if(kind==='scoop') this.scoopEvidenceAt=this.now;
    },delay);
  }
  process(packet,at) {
    const {o}=this;
    switch(packet.type) {
    case 'swap': {
      const first=this.serverSlots.get(packet.slot), old=this.serverSlots.get(packet.to);
      this.serverSlots.set(packet.to,first); this.serverSlots.set(packet.slot,old);
      this.slotReceipt(at,packet.slot,old,'swap'); this.slotReceipt(at,packet.to,first,'swap',o.swapDelay??0); break;
    }
    case 'select': this.serverSlot=packet.slot; break;
    case 'look': this.look=packet.direction; this.lookAt=at; break;
    case 'movement': {
      const {pos}=packet, prev=this.serverPose;
      const cell=this.server.getBlock(pos);
      // The server sees path intersections, not client.isInWater (which can
      // still be false if its block receipt is late or missing).
      const steps=Math.ceil(prev.distanceTo(pos)*8);
      for(let i=1;i<=steps;i++) {
        const p=prev.plus(pos.minus(prev).scaled(i/steps)), b=this.server.getBlock(p);
        if (b?.name==='water' && p.y-b.position.y<=8/9) this.contact=true;
      }
      this.fallDistance+=Math.max(0,prev.y-pos.y);
      if (packet.tick!==this.lastMoveTick) {
        this.grounded=packet.onGround ? this.grounded+1 : 0;
        this.lastMoveTick=packet.tick;
      }
      if (this.impact===undefined && packet.onGround && this.fallDistance>0) {
        this.impact=at; this.impactClient=packet.tick;
        const damage=this.contact?0:Math.max(0,Math.ceil(this.fallDistance-3-eps));
        this.hp=Math.max(0,this.hp-damage);
        this.net.receipt(at,()=>{this.clientHp=this.hp;});
      }
      if (cell?.name==='water') this.contact=true;
      this.serverPose=pos; this.poseAt=at; break;
    }
    case 'use': {
      const {kind,cell,slot}=packet, pour=kind==='pour';
      assert.equal(o.ultrawarm,false,'bucket in unverified/hot dimension');
      assert.ok(this.permitted(this.at,kind),'protected-region write');
      assert.equal(this.enabled,true);
      assert.equal(this.lookAt,at,'look must precede use');
      assert.equal(this.poseAt,at,'position must precede use');
      assert.equal(this.serverSlot,slot);
      assert.equal(this.serverSlots.get(slot),pour?'water_bucket':'bucket');
      assert.equal(key(cell),key(this.at),'wrong cell on wire');
      assert.equal(key(trace(this.server,this.serverPose,this.look,!pour)??{}),key(this.at),'server ray or reach rejected');
      if (pour) {
        assert.equal(this.server.getBlock(this.at).name,'air');
        assert.equal(this.impact,undefined,'pour after dry impact');
        assert.ok(o.height>3 && o.motion!=='jump');
        assert.equal(this.uses.length,0,'replayed pour');
      } else {
        assert.equal(this.uses.length,1);
        assert.ok(this.grounded>=2 && this.impact!==undefined && this.hp>0,'premature scoop');
        assert.equal(this.server.getBlock(this.at).name,'water');
        assert.ok(this.received.includes('pourBlock') && this.received.includes('pourSlot'),'unconfirmed source was scooped');
      }
      const name=pour?'water':'air', item=pour?'bucket':'water_bucket';
      this.server.set(this.at,name,pour?{level:0}:undefined); this.serverSlots.set(slot,item);
      this.uses.push({kind,at});
      const fault=o.fault;
      if (!(pour && fault==='missingPourBlock' || !pour && fault==='missingScoopBlock')) {
        this.net.receipt(at,()=>{
          this.client.set(this.at,name,pour?{level:0}:undefined);
          if (this.spill && fault==='cacheOnlyWet') {
            // Simulate a local water prediction and a local correction, neither
            // of which is proof that a server-side spill drained.
            this.client.set(this.spill,name,pour?{level:1}:undefined);
          }
          const receipt={epoch,dimension:o.dimension,...xyz(this.at),name,level:pour?0:undefined};
          if(pour && fault==='wrongSource') {
            for(const delta of [{epoch:epoch-1},{dimension:'the_end'},{x:this.at.x+1},{level:1}]) {
              this.ref.serverBlock({...receipt,...delta});
            }
            return;
          }
          this.ref.serverBlock(receipt);
          this.received.push(kind+'Block');
          if(!pour) this.scoopEvidenceAt=this.now;
        },o.receiptOrder==='slotFirst'?75:0);
      }
      this.slotReceipt(at,slot,item,kind,pour && o.pourSlotDelay!=null?o.pourSlotDelay:o.receiptOrder==='slotFirst'?0:50);
      if(this.spill) {
        // Removing the source before the first spread cancels it. An already
        // dry neighbor does NOT change state and earns no air receipt.
        this.fluidAt=pour || this.server.getBlock(this.spill).name==='water' ? at+5*this.period : null;
      }
      break;
    }
    }
  }
  flush(until,inclusive) {
    while(inclusive?this.nextServer<=until+eps:this.nextServer<until-eps) {
      const t=this.nextServer;
      while(this.net.up.length && this.net.up[0].at<=t+eps) this.process(this.net.up.shift().msg,t);
      if(this.fluidAt!=null && this.fluidAt<=t+eps) {
        const spread=this.server.getBlock(this.at).name==='water', name=spread?'water':'air', props=spread?{level:1}:undefined;
        this.fluidAt=null;
        assert.ok(this.permitted(this.spill,spread?'pour':'scoop'),'protected spill footprint');
        assert.notEqual(this.server.getBlock(this.spill).name,name,'no block update for unchanged fluid');
        this.fluidChanges.push({at:t,name});
        this.server.set(this.spill,name,props);
        if(!spread && this.o.fault==='lostDrain') {
          // Independently correct local cache without delivering the server
          // receipt. A stale local water block must not be the reason we fail.
          this.client.set(this.spill,'air');
        } else this.net.receipt(t,()=>{
          this.client.set(this.spill,name,props);
          this.ref.serverBlock({epoch,dimension:this.o.dimension,...xyz(this.spill),name,level:props?.level});
          this.received.push(spread?'spread':'drain');
        });
      }
      this.nextServer+=this.period;
    }
    this.net.deliver(until);
  }
  observe() {
    const o=this.o, e=this.bot.entity, slot=this.clientSlot;
    // Bound asymmetric uplink by half RTT plus the known skew and jitter.
    const frame={now:this.now,epoch,dimension:o.dimension,ultrawarm:o.ultrawarm,position:e.position,velocity:e.velocity,
      onGround:e.onGround,health:this.clientHp,enabled:this.enabled,owner:o.noOwner?null:'foreground',
      allowed:!o.blocked && !(o.fault==='interrupted' && this.impact!==undefined),
      heldSlot:slot,bucketSlot:[...this.clientSlots].find(([,name])=>name==='water_bucket')?.[0]??null,
      heldName:this.clientSlots.get(slot)??null,
      timing:{epoch:o.staleEpoch?epoch-1:epoch,sampleAt:this.now-(o.stale?60000:0),server_tps:o.tps,
        ping_ms:o.rtt,clientTickP95Ms:50,jitterMs:o.rtt*.1+o.jitter,
        phaseMs:o.rtt || o.jitter || o.tps!==20?this.period:o.phase},
      plannedMinY:o.motion==='parkour'?o.height:undefined};
    const report=this.ref.tick(frame,this.io);
    this.reports.push(report);
    if(report.cleanupConfirmed && this.cleanupAt===undefined) this.cleanupAt=this.now;
  }
  run() {
    const {o}=this;
    this.observe(); // confirmed original support
    if(o.motion!=='jump') {
      for(const w of [this.client,this.server]) w.set(this.platform,'air');
      this.bot.entity.onGround=false;
      if(o.motion==='knockback') this.bot.entity.velocity=v(.16,0,.04);
      if(o.motion==='parkour') this.bot.entity.velocity.y=.42;
    }
    for(let i=1;i<230;i++) {
      this.now=i*tickMs; this.flush(this.now,false);
      this.control.jump=o.motion==='jump' && i===1;
      this.physics.simulatePlayer(new PlayerState(this.bot,this.control),this.client).apply(this.bot);
      this.observe();
      this.movement(); // Mineflayer's normal movement follows physicsTick
      this.flush(this.now,true);
      if(this.impact!==undefined && this.now-this.impact>300 &&
          (!this.uses.length || this.ref.report().cleanupConfirmed)) break;
      if(o.terrain==='void' && this.bot.entity.position.y < -20) break;
    }
    return this;
  }
}

function pair(o={}) {
  const a=new Trial(o,false).run(), b=new Trial(o,true).run();
  assert.equal(a.inputs.filter(p=>p.type==='use').length,0);
  // Count attempts, not just successful held-item transformations.
  assert.equal(b.inputs.filter(p=>p.type==='use').length,b.uses.length);
  const rep=b.ref.report();
  if(rep.pourConfirmed) for(const s of ['pourBlock','pourSlot']) assert.ok(b.received.includes(s),s);
  if(rep.cleanupConfirmed) {
    for(const s of ['scoopBlock','scoopSlot']) assert.ok(b.received.includes(s),s);
    assert.equal(b.server.getBlock(b.at).name,'air');
    assert.equal(b.serverSlots.get(b.serverSlot),'water_bucket');
    if(b.spill) {
      assert.equal(b.server.getBlock(b.spill).name,'air'); assert.equal(b.client.getBlock(b.spill).name,'air');
      if(b.fluidChanges.length) assert.ok(b.received.includes('spread') && b.received.includes('drain'));
    }
  }
  if(b.uses.length) {
    assert.ok(b.uses[0].at+b.period<=a.impactClient+eps,
      'source installed too late for one full tick before dry impact: '+JSON.stringify(o));
    assert.ok(b.hp>a.hp,'eligible rescue must beat its own dry paired HP: '+JSON.stringify(o));
    if(!o.fault) {
      assert.equal(rep.survived,true); assert.equal(rep.pourConfirmed,true);
      assert.equal(rep.cleanupConfirmed,true,JSON.stringify(rep)); assert.equal(rep.leftoverCell,null);
      assert.equal(rep.effects,'confirmed');
    }
  } else assert.equal(b.hp,a.hp);
  return {a,b,rep};
}

test('pinned physics: paired height × RTT × TPS × phase gate against server packet time and HP',t=>{
  assert.equal(require('prismarine-physics/package.json').version,'1.11.1');
  let rescued=0, abstained=0;
  for(const height of [8,16,24,32,64]) for(const rtt of [0,50,100,200])
    for(const tps of [20,15,10]) for(const phase of [0,17]) {
      const {a,b}=pair({height,tps,rtt,phase,jitter:rtt?6:0,seed:height+tps+phase});
      assert.ok(a.hp<20 && a.impact!==undefined);
      // Classify eligibility from the baseline's actual prismarine poses,
      // independent of B's forecast or its decision to dispatch. Reserve the
      // whole advertised clock-phase envelope, not just this sample's delay.
      const uplinkMax=.6*rtt + a.o.jitter, phaseMax=rtt || tps!==20?a.period:phase;
      const target=a.at.offset(.5,0,.5);
      const inEnvelope=a.inputs.some(p=>p.type==='movement' && !p.onGround &&
        p.pos.offset(0,eyeHeight,0).distanceTo(target)<=4 &&
        p.at+uplinkMax+phaseMax+a.period<=a.impactClient+eps);
      assert.equal(b.uses.length,inEnvelope?2:0,'independent dry-pose window: '+[height,tps,rtt,phase]);
      if(b.uses.length) rescued++; else abstained++;
      if(!rtt && tps===20 && !phase) assert.equal(b.uses.length,2,'aligned rescue at height '+height);
      if(height>=32 && (rtt || tps!==20 || phase)) {
        assert.equal(b.uses.length,0,'no common dispatch tick at '+[height,rtt,tps,phase]);
        assert.ok(b.reports.some(r=>r.action==='abstain'));
      }
    }
  t.diagnostic(rescued+' full recoveries, '+abstained+' zero-write abstentions across 120 paired falls');
});

test('held, hotbar and reconciled main-inventory swaps; missing and late inventory abstain',()=>{
  for(const inventory of ['held','hotbar','main']) {
    const {b}=pair({inventory,height:24});
    assert.equal(b.uses.length,2,inventory);
    if(inventory!=='held') assert.ok(b.inputs.find(p=>p.type===(inventory==='hotbar'?'select':'swap')).at<b.uses[0].at);
  }
  for(const o of [{inventory:'missing'},{inventory:'main',swapDelay:3000}]) assert.equal(pair(o).b.uses.length,0);
});

test('shadow tracks real knockback drift and missed parkour, never ordinary jumps, safe drops or disabled writes',()=>{
  for(const motion of ['knockback','parkour']) {
    const {a,b}=pair({height:24,motion}); assert.ok(b.reports.some(r=>r.armed),motion);
    assert.equal(b.uses.length,2,motion); assert.ok(a.reports.some(r=>r.armed),'disabled shadow must still observe descent');
    if(motion==='knockback') assert.notEqual(b.platform.x,b.at.x);
  }
  for(const o of [{height:0,motion:'jump'},{height:1},{height:2},{height:3}]) {
    const {b}=pair(o); assert.equal(b.uses.length,0);
    assert.ok(!b.reports.some(r=>r.armed),JSON.stringify(o));
  }
});

test('hard vetoes: dimension, first landing surface, basin, lease/lock and timing freshness',()=>{
  for(const o of [{dimension:'the_nether',ultrawarm:true},{ultrawarm:null},{dimension:'the_end',terrain:'void'},
    ...['stone_slab','oak_stairs','oak_leaves','kelp','waterlogged','gravel','lava','lavaAdjacent','unloaded','uncontained','deepWater'].map(terrain=>({terrain})),
    {policy:'protected'},{policy:'noScoop'},{terrain:'spillCup',policy:'protectedSpill'},
    {noOwner:true},{blocked:true},{stale:true},{staleEpoch:true}]) {
    const {b}=pair(o); assert.equal(b.uses.length,0,JSON.stringify(o));
    assert.ok(b.reports.some(r=>r.action==='abstain' && r.armed),JSON.stringify(o));
    if(o.terrain==='deepWater') { assert.equal(b.hp,20); assert.equal(b.ref.report().reason,'existing_deep_water'); }
    if(o.terrain==='void') { assert.equal(b.impact,undefined); assert.ok(b.bot.entity.position.y < -20); }
  }
});

test('two-cell basin: fast scoop restores a dry cup without a fictitious neighbor update',()=>{
  const {rep,b}=pair({height:8,terrain:'spillCup'});
  const [pour,scoop]=b.uses;
  assert.ok(scoop.at-pour.at<5*b.period);
  assert.deepEqual(b.fluidChanges,[]);
  assert.deepEqual(b.received.filter(k=>k==='spread' || k==='drain'),[]);
  assert.equal(b.cleanupAt,b.scoopEvidenceAt,'no fluid interval to wait once both scoop receipts have arrived');
  assert.equal(rep.cleanupConfirmed,true); assert.equal(rep.leftoverCell,null);
});

test('two-cell basin: possible spread with no observed wet cells waits for the bounded dry check',()=>{
  const {rep,b}=pair({terrain:'spillCup',pourSlotDelay:240});
  const [pour,scoop]=b.uses;
  // A bucket packet and the first fluid tick reach the same server tick.
  // Packet processing wins here, but the controller cannot assume that order.
  assert.equal(scoop.at-pour.at,5*b.period);
  assert.deepEqual(b.fluidChanges,[]);
  assert.deepEqual(b.received.filter(k=>k==='spread' || k==='drain'),[]);
  assert.ok(b.scoopEvidenceAt<scoop.at+5*b.period);
  assert.ok(b.cleanupAt>=scoop.at+5*b.period);
  assert.equal(rep.cleanupConfirmed,true); assert.equal(rep.leftoverCell,null);
});

test('two-cell basin: previously wet neighbor needs its own drain evidence, even with a dry cache',()=>{
  const o={terrain:'spillCup',pourSlotDelay:420};
  const slow=pair(o);
  const [pour,scoop]=slow.b.uses;
  assert.ok(scoop.at-pour.at>5*slow.b.period);
  assert.deepEqual(slow.b.fluidChanges,[{at:pour.at+5*slow.b.period,name:'water'},{at:scoop.at+5*slow.b.period,name:'air'}]);
  assert.equal(slow.rep.cleanupConfirmed,true);
  for(const fault of ['lostDrain','cacheOnlyWet']) {
    const {rep,b}=pair({...o,pourSlotDelay:fault==='cacheOnlyWet'?0:o.pourSlotDelay,fault});
    assert.ok(b.received.includes('scoopSlot') && b.received.includes('scoopBlock'));
    assert.equal(b.received.includes('drain'),false);
    assert.equal(b.received.includes('spread'),fault==='lostDrain');
    assert.deepEqual(b.fluidChanges.map(e=>e.name),fault==='cacheOnlyWet'?[]:['water','air']);
    assert.equal(b.client.getBlock(b.spill).name,'air');
    assert.equal(rep.reason,'drainage_unverified',fault); assert.equal(rep.cleanupConfirmed,false);
    assert.equal(rep.effects,'unknown'); assert.deepEqual(rep.leftoverCell,{...xyz(b.at),dimension:b.o.dimension,epoch});
  }
});

test('two-cell basin: stale wet cache can catch up; a new wet edge cannot reuse an old air receipt',()=>{
  for(const rewet of [false,true]) {
    const b=new Trial({terrain:'spillCup',pourSlotDelay:420},true);
    // Keep reconciliation open while the client sees the first drain and a
    // later local change. There is exactly one authoritative drain packet.
    const slotReceipt=b.slotReceipt.bind(b), onBlock=b.ref.serverBlock.bind(b.ref);
    b.slotReceipt=(at,slot,name,kind,delay)=>slotReceipt(at,slot,name,kind,kind==='scoop'?650:delay);
    b.ref.serverBlock=event=>{
      onBlock(event);
      if(key(event)!==key(b.spill) || event.name!=='air') return;
      const wet=()=>b.client.set(b.spill,'water',{level:1});
      if(rewet) b.net.receipt(b.now,wet,100); // first let physicsTick sample valid air
      else wet(); // packet arrived, but cache has not yet reflected it
      b.net.receipt(b.now,()=>b.client.set(b.spill,'air'),200);
    };
    b.run();
    assert.equal(b.received.filter(k=>k==='drain').length,1);
    assert.equal(b.client.getBlock(b.spill).name,'air');
    const rep=b.ref.report();
    assert.equal(rep.cleanupConfirmed,!rewet,rewet?'second wetting needs a fresh drain':'lagging cache converged');
    assert.equal(rep.effects,rewet?'unknown':'confirmed');
    assert.equal(rep.reason,rewet?'drainage_unverified':null);
    assert.deepEqual(rep.leftoverCell,rewet?{...xyz(b.at),dimension:b.o.dimension,epoch}:null);
  }
});

test('late/reordered receipts reconcile; missing block OR slot and interrupted cleanup stay unknown',()=>{
  assert.equal(pair({receiptOrder:'slotFirst'}).rep.cleanupConfirmed,true);
  for(const fault of ['missingPourBlock','missingPourSlot','wrongSource','wrongSlot','missingScoopBlock','missingScoopSlot','interrupted']) {
    const {b,rep}=pair({fault});
    const lostPour=fault.startsWith('missingPour') || fault.startsWith('wrong');
    assert.equal(b.uses.length,lostPour || fault==='interrupted'?1:2,fault);
    assert.equal(rep.survived,b.hp>0,'survival must remain independent of missing receipts');
    assert.equal(rep.pourConfirmed,!lostPour); assert.equal(rep.cleanupConfirmed,false);
    assert.equal(rep.effects,'unknown');
    assert.deepEqual(rep.leftoverCell,{...xyz(b.at),dimension:b.o.dimension,epoch});
  }
});

test('host opt-in defaults off; A* neighbors cannot offer a dry bucket cliff edge',()=>{
  assert.equal(new BodyPort().fallWaterReflex,false);
  assert.equal(new AutonomyStack().fallWaterReflex,false);
  for(const h of [8,16,24,32,64]) for(const mode of ['safe','wilderness']) {
    const world=new World(), cliff=v(0,h,0);
    world.set(cliff,'stone');
    const terrain=new TerrainView({rawBlock:world.getBlock}), spec=routeSpec({mode,maxDropDown:64,fallWaterReflex:true});
    const moves=new NavigationMovements({terrain,spec,blockPolicy:new BlockWritePolicy(),worldProfile:'local',dimension:'overworld'});
    const edges=[...moves.neighbors(moves.graph.identify(cliff.offset(0,1,0)))].filter(Boolean);
    assert.ok(edges.every(e=>cliff.y+1-e.y<=3 && !/bucket|mlg/i.test(e.primitive)),mode+' '+h);
  }
});

test('BodyPort fall-water lease is not globally blocked by unrelated distant uncertainCells', () => {
  const body = new FakeBodyAdapter({ position: { x: 0.5, y: 80, z: 0.5 } });
  const stop = new StopLatch();
  const slot = new ActionArbiter(body);
  body.connect('local', 1);
  body.setAutonomyPolicy({ fallWaterReflex: true });
  body.bindFallWaterArbiter(slot, stop);

  // Distant fenced cell does NOT disable fall-water reflex under player
  body.verifier.uncertainCells.add('20,64,20');
  const lease = body.tryAcquireFallWaterLease({ epoch: 1, stopGeneration: 0 });
  assert.ok(lease, 'distant uncertain cell should not disable FallWaterReflex');
  lease.release();

  // Fenced cell directly in landing column or explicit targetCells blocks it
  assert.equal(body.tryAcquireFallWaterLease({ epoch: 1, stopGeneration: 0, targetCells: [{ x: 20, y: 64, z: 20 }] }), null);
  body.verifier.uncertainCells.add('0,64,0');
  assert.equal(body.tryAcquireFallWaterLease({ epoch: 1, stopGeneration: 0 }), null);
});

test('readDimensionTypes and driver.bedWorks track server dimension_type codec across dimension switches', async (t) => {
  const codec = {
    value: {
      'minecraft:dimension_type': {
        value: {
          value: {
            value: {
              value: [
                { name: { value: 'minecraft:overworld' }, element: { value: { ultrawarm: { type: 'byte', value: 0 }, bed_works: { type: 'byte', value: 1 }, respawn_anchor_works: { type: 'byte', value: 0 } } } },
                { name: { value: 'minecraft:the_nether' }, element: { value: { ultrawarm: { type: 'byte', value: 1 }, bed_works: { type: 'byte', value: 0 }, respawn_anchor_works: { type: 'byte', value: 1 } } } },
                { name: { value: 'minecraft:the_end' }, element: { value: { ultrawarm: { type: 'byte', value: 0 }, bed_works: { type: 'byte', value: 0 }, respawn_anchor_works: { type: 'byte', value: 0 } } } },
                { name: { value: 'minecraft:cave_dim' }, element: { value: { ultrawarm: { type: 'byte', value: 0 }, bed_works: { type: 'byte', value: 0 }, respawn_anchor_works: { type: 'byte', value: 0 } } } },
              ],
            },
          },
        },
      },
    },
  };
  const parsed = readDimensionTypes(codec);
  assert.deepEqual(parsed.get('overworld'), { ultrawarm: false, bedWorks: true, respawnAnchorWorks: false });
  assert.deepEqual(parsed.get('the_nether'), { ultrawarm: true, bedWorks: false, respawnAnchorWorks: true });
  assert.deepEqual(parsed.get('the_end'), { ultrawarm: false, bedWorks: false, respawnAnchorWorks: false });
  assert.deepEqual(parsed.get('cave_dim'), { ultrawarm: false, bedWorks: false, respawnAnchorWorks: false });

  const bot = Object.assign(new EventEmitter(), {
    _client: Object.assign(new EventEmitter(), { write() { return true; } }),
    username: 'GeminiOVO',
    players: {},
    entities: {},
    game: { dimension: 'overworld', minY: -64 },
    entity: { position: v(0.5, 64, 0.5), yaw: 0, pitch: 0, height: 1.8, width: 0.6, eyeHeight: 1.62, effects: {} },
    food: 20,
    health: 20,
    registry: data,
    inventory: { slots: Array(46).fill(null), emptySlotCount: () => 35 },
    pathfinder: { setMovements() {}, setGoal() {}, async goto() {} },
    blockAt(p) {
      const name = p.y < 64 ? 'stone' : 'air';
      const def = data.blocksByName[name];
      return { name, type: def.id, stateId: def.defaultState, position: p, boundingBox: name === 'stone' ? 'block' : 'empty' };
    },
    setControlState() {},
    clearControlStates() {},
    stopDigging() {},
    end() {},
  });

  const driver = createMineflayerDriver(
    { name: 'local', host: '127.0.0.1', port: 43210, version: '1.20.1', username: 'GeminiOVO', auth: 'offline' },
    { resolveEndpoint: async () => ({ host: '127.0.0.1', port: 43210 }), createBotImpl: () => bot, loadPathfinder() {} },
  );
  t.after(() => driver.disconnect());
  await driver.connect(1);
  bot._client.emit('login', { dimensionCodec: codec });
  bot.emit('spawn');
  await driver.waitForSpawn(1);

  assert.equal(driver.bedWorks(), true);
  assert.equal(driver.snapshot().bedWorks, true);

  bot.game.dimension = 'the_nether';
  bot.emit('respawn');
  assert.equal(driver.bedWorks(), false);
  assert.equal(driver.snapshot().bedWorks, false);

  bot.game.dimension = 'the_end';
  bot.emit('respawn');
  assert.equal(driver.bedWorks(), false);

  bot.game.dimension = 'cave_dim';
  bot._client.emit('respawn', { dimension: 'minecraft:cave_dim' });
  bot.emit('game');
  assert.equal(driver.bedWorks(), false);

  bot.game.dimension = 'overworld';
  bot._client.emit('respawn', { dimension: 'minecraft:overworld' });
  bot.emit('respawn');
  assert.equal(driver.bedWorks(), true);
  assert.equal(driver.snapshot().bedWorks, true);
});

test('S7: MineflayerFallWater does not call driver.snapshot() on disabled physics ticks or when isUltrawarm() is provided', () => {
  let snapshotCalls = 0;
  const session = {
    ended: false,
    gate: { done: true },
    bot: {
      game: { dimension: 'overworld', gameMode: 'survival' },
      health: 20,
      entity: {
        position: v(0.5, 80, 0.5),
        velocity: v(0, -0.5, 0),
        onGround: false,
        eyeHeight: 1.62,
        isInWater: false,
        isInLava: false,
        elytraFlying: false,
        effects: {},
      },
      inventory: { slots: Array(46).fill(null), selectedItem: null },
    },
  };
  const disabledDriver = {
    epoch: 1,
    halted: false,
    autonomy: { fallWaterReflex: false },
    stopLatch: { halted: false },
    controls: { signal: { aborted: false } },
    pending: new Set(),
    ledger: { inventoryStateStale: false, slots: new Map(), item: () => null },
    session,
    snapshot() {
      snapshotCalls++;
      return { ultrawarm: false };
    },
  };
  const fwDisabled = new MineflayerFallWater(disabledDriver, session);
  for (let i = 0; i < 20; i++) {
    session.bot.entity.position = v(0.5, 80 - i * 0.5, 0.5);
    fwDisabled.tick(1000 + i * 50);
  }
  assert.equal(snapshotCalls, 0, 'disabled fall-water reflex ticks must never call driver.snapshot()');

  // Enabled reflex with lightweight isUltrawarm() also invokes snapshot() 0 times
  let ultraCalls = 0;
  const enabledDriver = {
    ...disabledDriver,
    autonomy: { fallWaterReflex: true },
    telemetryData: { serverTpsSamples: [], tickDeltas: [] },
    isUltrawarm() {
      ultraCalls++;
      return false;
    },
    worldSnapshot() {
      return { readCell: () => ({ state: 'unknown' }) };
    },
  };
  const fwEnabled = new MineflayerFallWater(enabledDriver, session);
  for (let i = 0; i < 20; i++) {
    session.bot.entity.position = v(0.5, 80 - i * 0.5, 0.5);
    fwEnabled.tick(3000 + i * 50);
  }
  assert.equal(snapshotCalls, 0, 'enabled fall-water reflex with isUltrawarm() must never call driver.snapshot()');
  assert.ok(ultraCalls >= 20);
});

test('Batch2 cleanup: FallWaterReflex pours on moss_block denylist surface, tolerates 25-110ms tick jitter, allows NightVision, and aborts on Levitation', () => {
  const mossRef = new FallWaterReflex();
  const io = {
    blockAt: (pos) => {
      if (pos.x === 0 && pos.z === 0 && pos.y === 79) return { name: 'stone', shapes: [[0, 0, 0, 1, 1, 1]], properties: {} };
      if (pos.y === 64 && Math.abs(pos.x) + Math.abs(pos.z) === 1) return { name: 'stone', shapes: [[0, 0, 0, 1, 1, 1]], properties: {} };
      if (pos.y <= 63) return { name: 'moss_block', shapes: [[0, 0, 0, 1, 1, 1]], properties: {} };
      return { name: 'air', shapes: [], properties: {} };
    },
    canWrite: () => true,
    prepare: () => 'sent',
    use: () => 'sent',
  };
  const timing = { epoch: 1, sampleAt: 0, server_tps: 20, clientTickP95Ms: 50, ping_ms: 0, phaseMs: 50, jitterMs: 0 };
  const owner = {};
  mossRef.tick({ now: 0, epoch: 1, dimension: 'overworld', ultrawarm: false, position: v(0.5, 80, 0.5), velocity: v(0, -0.0784, 0), onGround: true, health: 20, enabled: true, allowed: true, owner, heldSlot: 36, heldName: 'water_bucket', timing }, io);
  const res = mossRef.tick({ now: 100, epoch: 1, dimension: 'overworld', ultrawarm: false, position: v(0.5, 65.8, 0.5), velocity: v(0, -0.7, 0), onGround: false, health: 20, enabled: true, allowed: true, owner, heldSlot: 36, heldName: 'water_bucket', timing: { ...timing, sampleAt: 100 } }, io);
  assert.equal(res.action, 'pour');

  const session = {
    ended: false,
    dimensionType: 'overworld',
    fallWaterLevel: 'overworld',
    ultrawarm: false,
    gate: { done: true },
    bot: {
      game: { dimension: 'overworld', gameMode: 'survival' },
      health: 20,
      registry: data,
      entity: { position: v(0.5, 80, 0.5), velocity: v(0, -0.5, 0), onGround: false, eyeHeight: 1.62, isInWater: false, isInLava: false, elytraFlying: false, effects: { 16: { id: 16, name: 'night_vision', amplifier: 0, duration: 100 } } },
      inventory: { slots: Array(46).fill(null), selectedItem: null },
      getControlState: () => false,
    },
  };
  const drv = {
    session,
    epoch: 1,
    autonomy: { fallWaterReflex: true },
    stopLatch: { halted: false },
    controls: { signal: { aborted: false } },
    pending: new Set(),
    ledger: { inventoryStateStale: false, slots: new Map(), item: () => null },
    telemetryData: { serverTpsSamples: [20, 20, 20], tickDeltas: [25, 50, 50, 50, 110] },
  };
  const fw = new MineflayerFallWater(drv, session);
  fw.pings = [{ at: 1000, ms: 20 }];
  fw.tpsAt = 1000;
  assert.ok(fw.timing(1100), 'tick deltas inside [20, 120]ms must be accepted');
  assert.equal(fw.idle(), true, 'benign Night Vision effect must NOT block fall-water reflex');
  session.bot.entity.effects = { 25: { id: 25, name: 'levitation', amplifier: 0, duration: 100 } };
  assert.equal(fw.idle(), false, 'Levitation must block fall-water reflex');
});
