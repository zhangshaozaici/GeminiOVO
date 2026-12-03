import { Vec3 } from 'vec3';
import { setTimeout as delay } from 'node:timers/promises';
import { BROKEN_REPLACEMENT_BLOCKS, ContractError, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { ActionTxnManager } from '../action-txn.js';
import { cell, key, offset } from './terrain.js';
import { admitDigWithQuote, doorCells, EntityIndex, miningEstimate, naturalScaffolds, naturalWaterLanding, NavigationMovements, toolAdmits, breakable, safeClearance, shaftExit, shoreFoothold } from './movements.js';
import { StuckWatchdog } from './stuck-watchdog.js';
import { StallDetector } from './stall-detector.js';
import { STOP_XZ, STOP_Y, WorldGeometry } from './work-geometry.js';
import { computeSwimControls, Locomotion } from './locomotion.js';
import { corridorBounds, eligibleContinuousWater, groundCorridor, jumpCorridor, sweptBodyClear, waterCorridor } from './corridor.js';
import { stanceCenter } from './stance-graph.js';
import { verifyPlacement } from '../placement-verifier.js';
import { isEyeSubmerged } from '../world/work-quote.js';
import { miningDurability, miningWear, withMiningAdmission } from '../policies.js';
import { parseToolInfo } from '../world-query/tool-snapshot.js';
import { scaffoldSupply, checkBridge, bridgeAfterReceipt, edgeBrake, settledBridgeGround } from './bridging.js';

export class NavigationStop extends Error {
  reason: any;
  constructor(reason: any) { super(reason); this.reason=reason; }
}
const stop: (reason: any) => never = (reason: any) => { throw new NavigationStop(reason); };
const xyz=(p: any)=>({x:p.x,y:p.y,z:p.z});
const targetPoint=(p: any,h=0)=>new Vec3(p.x+.5,p.y+h,p.z+.5);
const blockName=(p: any)=>p.rawName??p.state;
const asBlock=(block: any)=>(p: any)=>blockName(p)===block.name && (Number.isInteger(p.stateId) && Number.isInteger(block.stateId)
  ? p.stateId===block.stateId : Object.entries(block.properties).every(([k,v])=>p.properties?.[k]===v));

export function doorUseCells(t: any,pos: any) {
  const anchor=t.at(pos), parts=doorCells(t,pos).map(pos=>({pos,block:t.at(pos)}));
  if(parts.some(({block})=>!block.loaded || block.name!==anchor.name))return null;
  if(parts.length===2) {
    const [a,b]=parts.map(({block})=>block.properties.half);
    if(!(a==='lower' && b==='upper' || a==='upper' && b==='lower'))return null;
  }
  return parts;
}
function inCorridor({pos,column}: any,[x0,y0,z0,x1,y1,z1]: any) {
  if (!pos) return true;
  const {x,y,z}=pos;
  if (column) return Math.floor(x/16)>=Math.floor(x0/16) && Math.floor(x/16)<=Math.floor(x1/16) &&
    Math.floor(z/16)>=Math.floor(z0/16) && Math.floor(z/16)<=Math.floor(z1/16);
  return x>=x0 && x<=x1 && y>=y0 && y<=y1 && z>=z0 && z<=z1;
}

export class Executor {
  host: any;
  spec: any;
  ctx: any;
  edits: any;
  bot: any;
  t: any;
  now: () => number;
  watch: StuckWatchdog;
  corrections: number;
  motion: Locomotion;
  tickSeq: number;
  inputsSent: number;
  changeSeq: number;
  changedCells: any[];
  index: EntityIndex;
  controls: Map<string, boolean>;
  pendingWrite: any;
  latchedControls: boolean;
  trackTicks: any;
  releaseFrame: any;
  bridgeInDoubt!: boolean;
  bridgeBrake!: boolean;
  expectedWrites!: Map<string, any> | null;
  activeCorridor: any;
  lastEntitySample: number | undefined;
  confirmedBridgeCells!: any[];
  confirmedBase: any;

  constructor(host: any,spec: any,ctx: any,edits: any) {
    Object.assign(this,{host,spec,ctx,edits,bot:host.bot,t:host.terrain});
    this.now=host.now ?? (()=>performance.now());
    this.watch=new StallDetector({now:this.now,pendingWrite:()=>this.pendingWrite,
      onStall:(ms: any)=>ctx.recordPhase?.('stall_with_move_intent_ms',ms)});
    this.corrections=0;this.motion=new Locomotion(this);
    this.tickSeq=0;this.inputsSent=0;
    this.changeSeq=0;this.changedCells=[];this.index=new EntityIndex();this.controls=new Map();
    this.pendingWrite=null;
    this.latchedControls=Boolean(host.sleep || this.bot.physics);
  }
  guard() { if (this.bridgeInDoubt) stop('unconfirmed_edit');this.ctx.guard(); }
  async sleep(ms: any) {
    await (this.host.sleep ? this.host.sleep(ms,this.ctx.signal) : delay(ms,undefined,{signal:this.ctx.signal}));
    this.guard();
  }
  async tick() {
    if (this.host.sleep) {
      const before=this.tickSeq;
      await this.host.sleep(50,this.ctx.signal);
      // Some deterministic adapters emit physicsTick during sleep; count once.
      if (this.tickSeq===before) this.physicsTick();
      this.guard();return;
    }
    if (!this.latchedControls) return this.sleep(40); // Legacy discrete control adapters.
    const {bot,ctx:{signal}}=this;
    await new Promise<void>(resolve=>{
      const done=()=>{
        clearTimeout(timer); bot.off('physicsTick',tick); signal?.removeEventListener('abort',done); resolve();
      };
      const tick=()=>{if (!this.trackTicks) this.physicsTick();done();};
      const timer=setTimeout(done,Math.min(100,Math.max(1,(this.ctx.deadlineMs??Infinity)-this.now())));
      bot.once('physicsTick',tick);
      signal?.addEventListener('abort',done,{once:true});
      if (signal?.aborted) done();
    });
    this.guard();
  }
  physicsTick() { this.tickSeq++;this.releaseFrame?.(); }
  // Real Mineflayer can simulate several catch-up ticks before promise
  // continuations run. Count them all; never repeat a bank/launch input.
  trackParkourTicks() {
    this.trackTicks=()=>{
      this.physicsTick();
      // Fence a stop generation even inside a synchronous catch-up batch.
      try { this.guard(); } catch { this.clear(); }
    };
    this.bot.on('physicsTick',this.trackTicks);
    return ()=>{
      this.bot.off('physicsTick',this.trackTicks);
      this.trackTicks=null;
    };
  }
  async parkourFrame(controls: any) {
    this.guard();
    const before=this.tickSeq;
    this.releaseFrame=()=>{
      this.releaseFrame=null;
      // Sprint alone supplies no acceleration. Leave it latched so we don't
      // send redundant start/stop sprint packets at 20 Hz.
      for (const k of ['forward','back','left','right','jump','sneak']) this.control(k,false);
      if (this.bot.jumpQueued) this.bot.jumpQueued=false;
    };
    try {
      for (const k of ['sprint','sneak','forward','back','left','right','jump']) this.control(k,controls[k]===true);
      await this.tick();
      return this.tickSeq===before+1;
    } finally { this.releaseFrame?.(); }
  }
  async settleParkour() {
    // A missed jump can fall from the apex to a three-block-deep safe bottom.
    // No recovery keys here: coast to a fresh stance before choosing a route.
    const start=this.tickSeq, until=this.now()+1500;
    while (this.tickSeq-start<26 && this.now()<until) {
      this.guard();
      const e=this.bot.entity;
      if (this.ctx.signal?.aborted || this.motion.hazard() ||
          this.stance() && (e.onGround || this.motion.waterCell()) && Math.hypot(e.velocity.x,e.velocity.z)<.045) return;
      const before=this.tickSeq;
      await this.tick();
      if (this.tickSeq===before) return;
    }
  }
  control(name: any,on: any) {
    if (this.bridgeBrake && this.pendingWrite && on!==(name==='sneak')) stop('unconfirmed_edit');
    if ((this.controls.get(name)??false)===on && (this.latchedControls || !on)) return;
    this.controls.set(name,on);this.bot.setControlState(name,on);
    if (on) this.markInput();
  }
  markInput() {
    this.inputsSent++;
    this.ctx.markFirstInput?.();
    this.ctx.mutationRecord?.markInput?.();
  }
  clear() {
    if (this.bridgeBrake) {
      // Do not pulse sneak off at the lip, even during forced-move/abort cleanup.
      for (const k of ['forward','back','left','right','sprint','jump']) this.bot.setControlState(k,false);
      this.bot.setControlState('sneak',true);
    } else this.bot.clearControlStates();
    if (this.bot.jumpQueued) this.bot.jumpQueued=false;
    this.controls.clear();
    if (this.bridgeBrake) this.controls.set('sneak',true);
    this.watch.pause();
  }
  pose() {
    const p=this.bot?.entity?.position;
    return p ? xyz(p) : null;
  }
  stance() {return this.motion.stance();}
  oxygenLevel() { return this.host.body.ownOxygenLevel?.() ?? this.bot.oxygenLevel; }
  correct() {this.corrections++;this.clear();}
  serverBlock(packet: any) {
    const k=packet.pos && key(packet.pos);
    // A door stays armed until both halves arrive. Repeat packets for a
    // matching half are still part of that write; rollbacks are changes.
    if (k && this.expectedWrites?.get(k)?.(packet)) {
      if(this.pendingWrite?.action!=='use')this.expectedWrites.delete(k);
      return true;
    }
    this.invalidate(packet.pos);
    return false;
  }
  invalidate(pos: any,column=false,load=false) {
    const change={seq:++this.changeSeq,pos,column,load};
    // Keep an active hit even if a burst of unrelated packets rolls the
    // planner's bounded change journal over before the next physics tick.
    if (this.activeCorridor && inCorridor(change,this.activeCorridor.bounds)) {
      this.activeCorridor.hit=change.seq;
      if (!change.pos || !this.activeCorridor.checkGeometry?.(change)) {
        this.activeCorridor.interrupt?.('changed');
      }
    }
    this.changedCells.push(change);
    if (this.changedCells.length>4096) this.changedCells.shift();
  }
  snapshotChanged(plan: any,fromIndex=0) {
    const {seq,view,path}=plan;
    if (seq===this.changeSeq) return false;
    if (this.changedCells[0]?.seq>seq+1) return true;
    if (path?.length) {
      let boxes=plan._pathBoxes?.[fromIndex], pathCols=plan._pathCols?.[fromIndex];
      if (!boxes) {
        boxes=[]; pathCols=new Set();
        for (let idx=fromIndex;idx<path.length;idx++) {
          const e=path[idx];
          const pts=[e];
          if (e.from) pts.push(e.from);
          if (e.outlet) pts.push(e.outlet);
          pts.push(...(e.affectedCells ?? [...(e.toBreak??[]),...(e.toPlace??[]),...(e.toUse??[])]));
          if (e.bridge?.cells) pts.push(...e.bridge.cells);
          if (e.parkour?.bounds) {
            const b=e.parkour.bounds;
            boxes.push([b[0]-1,b[1]-1,b[2]-1,b[3]+1,b[4]+1,b[5]+1]);
            for (let cx=Math.floor(b[0]/16);cx<=Math.floor(b[3]/16);cx++)
              for (let cz=Math.floor(b[2]/16);cz<=Math.floor(b[5]/16);cz++) pathCols.add(`${cx},${cz}`);
          }
          for (const p of pts) {
            const fx=Math.floor(p.x), fy=Math.floor(p.y), fz=Math.floor(p.z);
            boxes.push([fx-1,fy-1,fz-1,fx+1,fy+2,fz+1]);
            pathCols.add(`${Math.floor(fx/16)},${Math.floor(fz/16)}`);
          }
        }
        plan._pathBoxes??=[];
        plan._pathBoxes[fromIndex]=boxes;
        plan._pathCols??=[];
        plan._pathCols[fromIndex]=pathCols;
      }
      if (plan._pathLoaded===undefined) {
        plan._pathLoaded=plan.kind!=='failure' && path.slice(fromIndex).every((e: any)=>
          this.t.at(e).loaded && (!e.from || this.t.at(e.from).loaded));
      }
      return this.changedCells.some(c=>{
        if (c.seq<=seq) return false;
        if (!c.pos) return true;
        if (c.column && c.load) {
          if (view?.hasReadColumn && !view.hasReadColumn(c.pos)) return false;
          if (plan._pathLoaded && !pathCols.has(`${Math.floor(c.pos.x/16)},${Math.floor(c.pos.z/16)}`)) return false;
        }
        return boxes.some((b: any)=>inCorridor(c,b));
      });
    }
    return this.changedCells.some(c=>c.seq>seq && (!c.pos ||
      (c.column?view.hasReadColumn(c.pos):view.hasRead(c.pos))));
  }
  corridorChanged(seq: any,bounds: any) {
    if (bounds===this.activeCorridor?.bounds) {
      return this.activeCorridor.hit>seq || this.changedCells.some(c=>c.seq>seq && inCorridor(c,bounds));
    }
    if (seq<this.changeSeq && this.changedCells[0]?.seq>seq+1) return true;
    return this.changedCells.some(c=>c.seq>seq && inCorridor(c,bounds));
  }
  entityChanged() { this.lastEntitySample=undefined;this.activeCorridor?.checkEntities?.(); }
  entities() {
    const time=Math.floor(this.now()/50);
    if (this.lastEntitySample!==time) {
      this.lastEntitySample=time;
      this.index.refresh(this.bot.entities,this.bot.entity);
    }
    return this.index;
  }
  hit(mode: any,pos: any,opts?: any) {return new WorldGeometry(this.t).hit(mode,WorldGeometry.pose(this.bot.entity),pos,opts);}
  occupied(p: any,from=p) { return this.entities().occupies(p,from); }
  authorize(action: any,pos: any,{ terrain, allowReplaceable = false, ownWrite = null, foothold = false }: Record<string, any>={}) {
    this.guard();
    const k=key(pos), ownKey=ownWrite?(typeof ownWrite==='string'?ownWrite:key(ownWrite)):null;
    if ((k!==ownKey && this.host.verifier?.isWriteLocked?.(k)) || this.host.verifier?.uncertainCells?.has(k)) stop('write_fence');
    if (this.ctx.goal?.editExcluded?.(pos)) stop('changed');
    if (this.ctx.goal?.forbidsEdit?.(pos)) stop('zone_denied');
    const q={worldProfile:this.host.worldProfile,dimension:this.ctx.dimension??this.host.dimension?.(),pos};
    const policy=this.host.blockPolicy;
    if (!policy) stop('zone_denied');
    if (action==='use') {
      if (!this.spec.allowOpenDoors) stop('zone_denied');
      const verdict=policy.checkUse(q);
      if (!verdict.allowed) throw new ContractError(verdict.code,verdict.reason);
      return;
    }
    const view=terrain ?? this.t;
    const cellBlock=view.at(pos);
    if (this.spec.mode==='safe' && (action==='dig'
      ? !safeClearance(cellBlock,{bank:Boolean(this.motion.waterCell())})
      : !foothold)) stop('zone_denied');
    const isTargetEmpty=cellBlock.isAir===true;
    const isTargetReplaceable=Boolean(cellBlock.isReplaceable===true && !cellBlock.isWater && !cellBlock.isHazard && !cellBlock.isLava);
    if (!policy.canEditForNavigation({...q,action,isTargetEmpty,isTargetReplaceable,allowReplaceable}).allowed) stop('zone_denied');
  }
  async aim(point: any) {
    const input=this.host.aim ? this.host.aim(point) : this.bot.lookAt(point,true);
    this.markInput();await input;this.guard();
  }
  async steer(point: any) {
    const p=this.bot.entity.position, yaw=this.bot.entity.yaw;
    const heading=Math.atan2(p.x-point.x,p.z-point.z), delta=heading-yaw;
    if (!this.latchedControls || !Number.isFinite(yaw) ||
        Math.abs(Math.atan2(Math.sin(delta),Math.cos(delta)))>.035) await this.aim(point);
  }
  markWrite(action: any,pos: any,expected: any,dimension?: any) {
    this.pendingWrite={action,pos:xyz(pos),epoch:this.ctx.epoch,...(dimension!==undefined && {dimension})};
    this.expectedWrites=new Map(expected);
  }
  clearWrite() { this.pendingWrite=null;this.expectedWrites=null; }
  receiptScope(p: any) {
    const {dimension}=this.ctx;
    return (p.dimension===undefined || p.dimension===dimension) && this.host.dimension()===dimension;
  }
  async open(pos: any,checkPlan=()=>{}) {
    const {host,t,ctx}=this;
    const b=t.at(pos), feet=this.pose()!;
    if (!b.isWoodenDoorLike || (b.name.endsWith('_trapdoor') && cell(feet).x===pos.x &&
      cell(feet).z===pos.z && feet.y>=pos.y && feet.y<=pos.y+1.05)) stop('changed');
    const parts=doorUseCells(t,pos);
    if(!parts)stop('changed');
    if (b.properties.open) {
      if(parts.every(({block})=>block.properties.open===true))return;
      stop('changed');
    }
    const hit=this.hit('use',pos);
    if (!hit) stop('no_pose');
    await this.aim(new Vec3(hit.point.x,hit.point.y,hit.point.z));
    if (t.at(pos).stateId!==b.stateId || !this.hit('use',pos,{witness:hit})) stop('no_pose');
    const expected=new Map(parts.map(({pos:partPos,block})=>{
      this.authorize('use',partPos);
      if(t.at(partPos).stateId!==block.stateId)stop('changed');
      return [key(partPos),asBlock(t.describe({name:block.name,properties:{...block.properties,open:true}}))];
    }));
    const txnBody=!host.body?null
      :(host.body.epoch!=null && (typeof host.body.dimension==='function' || host.body.session?.bot?.game?.dimension!=null))
        ?host.body
        :{
          get epoch() { return host.body.epoch??ctx.epoch; },
          dimension:()=>(typeof host.body.dimension==='function'?host.body.dimension():host.dimension?.()??ctx.dimension??null),
          on:(event: any,fn: any)=>host.body.on?.(event,fn),
          off:(event: any,fn: any)=>host.body.off?.(event,fn),
          observedBlock:(p: any)=>host.body.observedBlock?.(p)??host.rawBlock?.(p)??null,
          rawBlock:(p: any)=>host.body.rawBlock?.(p)??host.rawBlock?.(p)??null,
          blockAt:(p: any)=>host.body.blockAt?.(p)??host.bot?.blockAt?.(p)??null,
        };
    const txnMgr=host.actionTxn??(txnBody?new ActionTxnManager({body:txnBody,placementVerifier:host.verifier}):null);
    let lateActive=false;
    const match=(obs: any)=>{
      const ok=parts.every(({pos:partPos})=>{
        const k=key(partPos), checkFn=expected.get(k);
        return obs.changedBlocks.some((cb: any)=>key(cb.pos)===k && checkFn!({
          pos:cb.pos,
          state:cb.afterState,
          rawName:cb.afterState,
          stateId:cb.afterStateId,
          properties:cb.properties,
        }));
      });
      if (ok && lateActive) {
        lateActive=false;
        this.clearWrite();
        for (const part of parts) host.memory?.resolveDoor(part.pos);
      }
      return ok;
    };
    const txnAbort=new AbortController();
    const forwardAbort=()=>txnAbort.abort(ctx.signal?.reason);
    if (ctx.signal) {
      if (ctx.signal.aborted) forwardAbort();
      else ctx.signal.addEventListener('abort',forwardAbort,{once:true});
    }
    let txnDone=false, pump: any=null;
    const startPump=()=>{
      if (!host.sleep || pump || txnDone) return;
      pump=(async()=>{
        const end=this.now()+1000;
        while (!txnDone && this.now()<end) {
          try { await this.sleep(25); }
          catch { txnAbort.abort(); break; }
          await Promise.resolve();
          await Promise.resolve();
        }
        if (!txnDone) txnAbort.abort();
      })();
    };
    const send=async()=>{
      this.markWrite('use',pos,expected);
      for (const part of parts) host.memory?.markDoor(part.pos,part.block.name);
      try {
        const res=await host.useDoor(pos,hit,ctx);
        if (res!==false) this.inputsSent++;
        if (res!==false && host.sleep) {
          queueMicrotask(()=>queueMicrotask(()=>queueMicrotask(()=>queueMicrotask(startPump))));
        }
        return res;
      } catch (err: any) {
        if (!txnMgr || err?.details?.dispatch==='notSent') {
          this.clearWrite();
          for (const part of parts) host.memory?.resolveDoor(part.pos);
        }
        throw err;
      }
    };
    try {
      const txn=await txnMgr.run({
        epoch:ctx.epoch,
        dimension:ctx.dimension,
        signal:txnAbort.signal,
        mutationRecord:ctx.mutationRecord,softYieldSignal:ctx.softYieldSignal,
        writeCells:parts.map(p=>p.pos),
        timeoutMs:1000,
        match,
        guard:()=>{ this.guard(); checkPlan(); },
        beforeSend:()=>{ this.guard(); checkPlan(); },
      },send).finally(()=>{ txnDone=true; });
      if (pump) await pump;
      if (txn.dispatch==='notSent') {
        this.clearWrite();
        for (const part of parts) host.memory?.resolveDoor(part.pos);
        stop('changed');
      }
      if (txn.effects===FX.CONFIRMED && txn.goalMet===true) {
        this.edits.opened++;
        this.clearWrite();
        for (const part of parts) host.memory?.resolveDoor(part.pos);
        return;
      }
      lateActive=Boolean(txn.fencedCells?.length);
      stop('unconfirmed_edit');
    } finally {
      txnDone=true;
      ctx.signal?.removeEventListener('abort',forwardAbort);
      if (pump) await pump.catch(()=>{});
    }
  }
  async dig(pos: any,expected: any,checkSupport=()=>{},plannedTool?: any) {
    const {host,t,ctx}=this;
    // The driver still owns equipping and dispatch. Scope its shared tool
    // selector to this cut so a fast, nearly broken tool cannot win again.
    const admit=(item: any)=>!item || ((!plannedTool || item.name===plannedTool) &&
      miningDurability(item,t.data.itemsByName[item.name])>miningWear(item));
    const isCleared=(b: any)=>b.loaded && !b.fenced && !b.isHazard && !b.isWater && (b.isAir || !b.shapes.length);
    const check=(held=false,allowCleared=false,ownWrite: any=null)=>{
      this.authorize('dig',pos,{ownWrite});checkSupport();
      const before=t.at(pos);
      if (before.fenced) stop('write_fence');
      if (!before.loaded) stop('changed');
      if (isCleared(before)) {
        if (allowCleared) return 'already_cleared';
        stop('changed');
      }
      if (!breakable(before) || before.isHazard || before.isWater) stop('changed');
      const submerged=isEyeSubmerged(this.t,this.motion.eye());
      const cost=withMiningAdmission(admit,()=>miningEstimate(host.miningCost,(b: any)=>toolAdmits(host,b,{held}),pos,before,
        {grounded:this.bot.entity.onGround!==false,submerged}));
      if (!Number.isFinite(cost)) {
        if (expected && before.name!==expected.name) {
          const anyCost=miningEstimate(host.miningCost,(b: any)=>toolAdmits(host,b,{held:false}),pos,before,
            {grounded:this.bot.entity.onGround!==false,submerged});
          if (Number.isFinite(anyCost)) stop('changed');
        }
        stop('needs_tool');
      }
      const snap=host.toolSnapshot?.() ?? host.body?.toolSnapshot?.() ?? null;
      const invTools=this.bot?.inventory?.slots?.filter((i: any)=>i && admit(i) && (parseToolInfo(i.name) || i.type!=null || i.itemId!=null)) ?? [];
      const snapTools=snap?.usableTools?.filter((i: any)=>admit(i)) ?? [];
      const hasRealTools=Boolean(snapTools.length || invTools.length);
      const heldSlot=snap?.heldSlot ?? (Number.isInteger(this.bot?.quickBarSlot)?36+this.bot.quickBarSlot:this.bot?.heldItem?.slot);
      const toolContext=hasRealTools ? {
        items:snapTools.length?snapTools:invTools,
        held:(snapTools.length?snapTools:invTools).find((i: any)=>heldSlot!=null && i.slot===heldSlot) ?? (admit(this.bot?.heldItem)?this.bot?.heldItem:null),
        effects:this.bot?.entity?.effects ?? {},
        helmet:this.bot?.inventory?.slots?.[5] ?? null,
      } : null;
      const useMockedCost=Boolean(host.miningCost || !hasRealTools);
      const quoteTerrain=ownWrite ? t.withoutWriteFences(key(ownWrite)) : t;
      const quoted=admitDigWithQuote({
        terrain:quoteTerrain,
        pose:{
          feet:this.pose(),
          width:this.bot.entity.width??.6,
          height:this.bot.entity.height??1.8,
          eyeHeight:this.bot.entity.eyeHeight??1.62,
          onGround:this.bot.entity.onGround!==false,
          airSupply:this.motion.airSupply?.(),
          oxygenLevel:this.oxygenLevel(),
        },
        targetPos:pos,
        rawBlock:host.rawBlock?.(pos) ?? before,
        toolContext,
        mockedCostMs:useMockedCost?cost:null,
        worldProfile:host.worldProfile,
        dimension:ctx.dimension??host.dimension?.(),
        allowWater:this.spec.allowWater!==false,
        requireAirPocket:false,
        corridorCells:[cell(this.pose()),pos],
        receiptTailMs:180,
        airSupply:this.motion.airSupply?.(),
        oxygenLevel:this.oxygenLevel(),
      });
      if (!quoted.ok) {
        if (quoted.reason==='no_pose' && !held && !host.cut && host.prepareDig) {
          // Allow prepareDig to move/adjust pose before final hit verification.
        } else if (quoted.reason!=='no_pose' || held) {
          stop(quoted.reason);
        }
      }
      return before;
    };
    if (this.edits.broken>=this.spec.maxBreak) stop('edit_budget');
    if (check(false,true)==='already_cleared') return;
    const b=host.rawBlock(pos);
    if (!b) stop('changed');
    const mark=()=>this.markWrite('dig',pos,[[key(pos),(p: any)=>BROKEN_REPLACEMENT_BLOCKS.has(blockName(p)) &&
      (p.stateId==null || p.stateId!==b.stateId)]]);
    try {
      if (host.cut) {
        const wasLocked=Boolean(this.host.verifier?.isWriteLocked?.(key(pos)));
        await withMiningAdmission(admit,()=>host.cut(b,pos,(p: any)=>{
          const own=!wasLocked && key(p)===key(pos) ? p : null;
          if (key(p)!==key(pos)) this.authorize('dig',p,{ownWrite:own});
          check(true,false,own);mark();this.inputsSent++;
        },ctx));
      } else {
        // Simulated bodies use the same evidence and synchronous send boundary.
        await host.prepareDig?.(b);this.guard();
        const hit=this.hit('dig',pos);
        if(!hit) stop('no_pose');
        await this.aim(new Vec3(hit.point.x,hit.point.y,hit.point.z));
        await host.verifier.verifyDig({epoch:ctx.epoch,pos,prevStateId:b.stateId,signal:ctx.signal,
          mutationRecord:ctx.mutationRecord,receiptScope:(p: any)=>this.receiptScope(p),beforeSend:()=>{
          check(true,false,pos);
          const live=host.rawBlock(pos);
          if (!live || !this.hit('dig',pos,{witness:hit})) stop('no_pose');
          return live;
        }},(live: any)=>{mark();const sent=host.sendDig(live,hit);if (sent!==false) this.markInput();return sent;});
      }
    } catch(err: any) {
      if (err.details?.dispatch==='notSent') {
        this.clearWrite();
        if (err.code==='OUT_OF_REACH') stop('no_pose');
      }
      if (!this.pendingWrite && err.details?.reason==='pickaxe_tier') stop('needs_tool');
      throw err;
    }
    this.clearWrite();this.edits.broken++;this.guard();
  }
  async pillar(pos: any,material: any,recheck: (terrain?: any, ownWrite?: any) => void = ()=>{}) {
    const {ctx,host}=this, body=host.body;
    if (!material || body.authoritativeCount(material)<1) stop('missing_scaffold');
    const cur=this.t.at(pos);
    if (this.edits.placed>=this.spec.maxPlace || !cur.loaded || cur.fenced || !(cur.isAir || cur.isReplaceable) || cur.isWater || cur.isHazard) stop('changed');
    this.authorize('place',pos,{ allowReplaceable: true });
    const packet={pos,block:material,epoch:ctx.epoch,pose:{stand:pos,support:offset(pos,0,-1,0),
      face:offset(pos,.5,.0001,.5),jumping:true}};
    const revision=this.corrections, validate=(terrain=this.t,ownWrite: any=null)=>{
      const at=cell(this.pose());
      if (this.corrections!==revision) stop('correction');
      if (at.x!==pos.x || at.z!==pos.z) stop('no_pose');
      recheck(terrain,ownWrite);
    };
    validate();
    let release;
    try {
      if (body.preparePlacement) {
        try { release=await body.preparePlacement(packet,ctx); }
        catch (err: any) {
          if (err.code!=='OUT_OF_REACH' || err.details?.dispatch!=='notSent') throw err;
          // The jump ran, but no placement was sent. Replan from a settled pose.
          const jumped=err.details.jumpDispatched || this.bot.entity.onGround===false;
          this.clear();
          if (jumped) { this.inputsSent++;await this.settleParkour(); }
          stop('no_pose');
        }
        this.inputsSent++;
      }
      const prepT=(typeof host.terrainForPrepared==='function' ? host.terrainForPrepared(packet) : null) ?? this.t;
      const before=body.authoritativeCount(material);
      if (before<1) stop('missing_scaffold');
      this.authorize('place',pos,{ terrain: prepT, allowReplaceable: true, ownWrite: pos });
      const liveCur=prepT.at(pos);
      if (!liveCur.loaded || liveCur.isWater || liveCur.isHazard || this.occupied(pos)) stop('changed');
      let started!: number;
      const receipt=verifyPlacement(body,host.verifier,packet,ctx,{receiptScope:(p: any)=>this.receiptScope(p),authorize:()=>{
        this.authorize('place',pos,{ terrain: prepT, allowReplaceable: true, ownWrite: pos });
        validate(prepT,pos);this.markWrite('place',pos,[[key(pos),asBlock(prepT.describe(material))]]);
        this.inputsSent++;started=this.now();
      }});
      release?.(); release=null; await receipt;
      this.clearWrite();this.edits.placed++;
      ctx.onPlaceConfirm?.(Math.max(0,this.now()-started));
      this.guard();
    } catch(err: any) {
      if (err.details?.dispatch==='notSent') this.clearWrite();
      throw err;
    } finally { release?.(); }
  }
  async placeFoothold(edge: any,from: any,checkPlan: any) {
    const {ctx,host}=this, {body}=host, {pos,support}=edge.foothold, material=edge.material;
    const validate=(t=this.t,ownWrite: any=null)=>{
      checkPlan();
      if (this.edits.placed>=this.spec.maxPlace) stop('edit_budget');
      if (body.authoritativeCount(material)<1) stop('missing_scaffold');
      this.authorize('place',pos,{terrain:t,ownWrite,foothold:true});
      const quote=shoreFoothold(t,from,pos,WorldGeometry.pose(this.bot.entity),{
        airSupply:this.motion.airSupply(),oxygenLevel:this.oxygenLevel(),
        receiptMs:host.memory?.placeConfirmTailMs??250,
      });
      if (!quote || key(quote.hit.support)!==key(support) || this.occupied(edge,from)) stop('no_pose');
      return quote.hit;
    };
    const hit=validate();
    const packet={pos,block:material,epoch:ctx.epoch,dimension:ctx.dimension,
      allowSupport:(_target: any,p: any)=>key(p)===key(support),pose:{stand:from,support,face:hit.point,jumping:false}};
    let release, started!: number;
    try {
      release=await body.preparePlacement(packet,ctx);
      const t=host.terrainForPrepared?.(packet) ?? this.t;
      await verifyPlacement(body,host.verifier,packet,ctx,{receiptScope:(p: any)=>this.receiptScope(p),authorize:()=>{
        validate(t,pos);
        this.markWrite('place',pos,[[key(pos),asBlock(t.describe(material))]]);
        this.inputsSent++;started=this.now();
      }});
      this.clearWrite();this.edits.placed++;
      ctx.onPlaceConfirm?.(Math.max(0,this.now()-started));
    } catch (err: any) {
      if (err.details?.dispatch==='notSent') this.clearWrite();
      throw err;
    } finally { release?.(); }
  }
  bridgeView(excludedLocks: any=null) {
    const terrain=excludedLocks?.size ? this.t.withoutWriteFences(excludedLocks).cached() : this.t.cached();
    return new NavigationMovements({terrain,spec:this.spec,goal:this.ctx.goal,
      lockedCells:this.host.verifier ? {has:(k: any)=>Boolean((!excludedLocks?.has(k) && this.host.verifier.isWriteLocked?.(k)) || this.host.verifier.uncertainCells?.has(k))} : undefined,
      entities:new EntityIndex(this.bot.entities,this.bot.entity),worldProfile:this.host.worldProfile,
      dimension:this.ctx.dimension,blockPolicy:this.host.blockPolicy,bridgeSupply:scaffoldSupply(this.host,naturalScaffolds)});
  }
  bridgeMotion(nextBack=false) {
    return {nextBack,jumpQueued:this.bot.jumpQueued,mounted:!!this.bot.vehicle};
  }
  async approachSide(m: any) {
    const {bot}=this, e=bot.entity, p=this.pose()!, revision=this.corrections;
    await this.aim(new Vec3(p.x-m.dx,p.y+(e.eyeHeight??1.62),p.z-m.dz));
    for (let i=0;i<60;i++) {
      this.guard();
      if (this.corrections!==revision) stop('correction');
      const brake=edgeBrake(this.t,m,e,this.bridgeMotion());
      if (!brake.safe) {
        if (!this.t.at(m.cells[0]).isAir) stop('changed');
        stop('no_pose');
      }
      if (brake.ready) return;
      // A backward key can survive multiple synchronous catch-up physics ticks
      // in Mineflayer. Disarm it on the very first frame, not on Promise resume.
      const back=!brake.visible && !brake.coastVisible && edgeBrake(this.t,m,e,this.bridgeMotion(true)).safe;
      const release=()=>this.control('back',false);
      if (back) { this.bot.once('physicsTick',release);this.control('back',true); }
      try { await this.tick(); }
      finally { if (back) { this.bot.off('physicsTick',release);release(); } }
    }
    stop('no_pose');
  }
  // Ordinary placement is free to re-equip the first matching item, and to
  // release its own sneak key. A bridge owns both until it leaves the lip.
  // Reuse the driver's dual-eye face check and its single no-look Mineflayer
  // dispatch, binding the *already equipped* hand to this exact witness.
  async prepareHeldBridge(packet: any) {
    const {body,rawBlock}=this.host, {bot}=this;
    const observe=(witness?: any)=>body.placeHit(packet.pos,bot,packet.allowSupport,true,witness);
    const hit=observe();
    if (!hit) stop('no_pose');
    const vec=(p: any)=>new Vec3(p.x,p.y,p.z);
    await this.aim(vec(hit.point));
    return ()=>{
      const live=observe(hit), support=live && (rawBlock?rawBlock(live.support):body.rawBlock(live.support));
      if (!support || key(support.position)!==key(packet.pose.support) ||
          key(offset(support.position,live.normal.x,live.normal.y,live.normal.z))!==key(packet.pos)) stop('no_pose');
      return ()=>{
        this.guard();
        const sent=bot._genericPlace(support,vec(live.normal),{forceLook:'ignore',swingArm:'right',delta:vec(live.delta)});
        if (sent!==false) this.markInput();
        return sent;
      };
    };
  }
  async bridgeStep(edge: any,from: any,checkPlan: any) {
    const {host,ctx,bot}=this, {body}=host, m=edge.bridge, pos=m.cells[0], cap=m.stage==='cap';
    const budget=()=>this.spec.maxPlace-this.edits.placed;
    const native=typeof body.placeHit==='function' && typeof bot._genericPlace==='function';
    const validate=(held=false,reservedCells: any=null)=>{
      this.guard();
      checkPlan();
      if (!native && !body.preparePlacement || !Number.isInteger(body.authoritativeInventorySeq?.())) stop('missing_scaffold');
      if (budget()<m.cells.length) stop('edit_budget');
      const ownSet=reservedCells ? new Set(reservedCells.map(key)) : null;
      const view=this.bridgeView(ownSet), current=checkBridge(view,m,budget());
      if (!current) {
        const denied=view.failureInfo()?.[0];
        if (denied) stop(denied);
        if (m.cells.some((c: any)=>view.lockedCells?.has(key(c)) || (!ownSet?.has(key(c)) && view.terrain.isWriteFenced?.(c)) || view.terrain.at(c).fenced))
          stop('write_fence');
        stop('changed');
      }
      for (const c of m.cells) this.authorize('place',c,{ terrain:view.terrain, allowReplaceable:false, ownWrite:ownSet?.has(key(c))?c:null });
      if (held && !view.bridgeSupply.some(s=>s.held && s.material===m.material && s.count>=m.cells.length))
        stop('missing_scaffold');
      return current;
    };
    if (cap && (!this.confirmedBase || key(this.confirmedBase.cells[0])!==key(m.support))) stop('changed');
    const initial=validate(), p=this.pose()!;
    if (key(cell(p))!==key(from) || bot.entity.onGround!==true) stop('no_pose');
    this.bridgeBrake=true;this.clear();
    // A stationary spawn frame can have zero Y velocity before the first
    // gravity collision. Wait on the old bank, with no horizontal input.
    const v=bot.entity.velocity;
    if (v?.y===0 && v.x===0 && v.z===0 && Math.hypot(p.x-from.x-.5,p.z-from.z-.5)<=STOP_XZ) {
      await this.tick();
      if (!bot.entity.onGround) await this.tick();
      if (key(this.stance()??{})!==key(from)) stop('no_pose');
    }
    if (cap ? !settledBridgeGround(this.t,bot.entity,this.bridgeMotion()) :
        !edgeBrake(this.t,m,bot.entity,this.bridgeMotion()).safe) stop('no_pose');
    const held=()=>scaffoldSupply(host,naturalScaffolds).some(s=>s.held && s.material===m.material && s.count>=m.cells.length);
    if (!held()) {
      const item=bot.inventory.slots[initial.slot];
      if (body.equip && ctx.wait) await body.equip(item,{...ctx,bot});
      else if (body.equipItem) await body.equipItem({item:m.material,destination:'hand'},ctx);
      else stop('missing_scaffold');
      this.guard();
    }
    if (!held()) stop('missing_scaffold');
    if (!cap) await this.approachSide(m);
    const allowSupport=(_target: any,support: any)=>key(support)===key(m.support);
    const liveHit=()=>{
      if (!cap) {
        const brake=edgeBrake(this.t,m,bot.entity,this.bridgeMotion());
        return brake.ready && brake.hit;
      }
      const {position:p,velocity:v}=bot.entity;
      if (!settledBridgeGround(this.t,bot.entity,this.bridgeMotion()) || Math.abs(p.y-from.y)>.01 || Math.hypot(v.x,v.z)>.025 ||
          Math.hypot(p.x-from.x-.5,p.z-from.z-.5)>STOP_XZ) return null;
      return this.hit('place',pos,{allowSupport});
    };
    const hit: any=liveHit();
    if (!hit) {
      if (!this.t.at(pos).isAir) stop('changed');
      stop('no_pose');
    }
    const packet={pos,block:m.material,epoch:ctx.epoch,dimension:ctx.dimension,allowSupport,
      pose:{stand:from,support:m.support,face:hit.point,jumping:false}};
    const revision=this.corrections;
    let release,prepareInput,started!: number,verifying=false;
    try {
      if (native) prepareInput=await this.prepareHeldBridge(packet);
      else release=await body.preparePlacement(packet,ctx);
      this.guard();
      verifying=true;
      const r=await verifyPlacement(body,host.verifier,packet,ctx,{receiptScope:(p: any)=>this.receiptScope(p),prepareInput,authorize:()=>{
        validate(true,m.cells);
        if (revision!==this.corrections || !liveHit() || this.occupied(pos)) stop('no_pose');
        this.markWrite('place',pos,[[key(pos),asBlock(this.t.describe(m.material))]],ctx.dimension);
        this.inputsSent++;this.watch.pause();started=this.now();
      }});
      if (r?.confirmed!==true || r.effects!=='confirmed') stop('unconfirmed_edit');
      this.clearWrite();this.edits.placed++;
      (this.confirmedBridgeCells??=[]).push(xyz(pos));
      ctx.onPlaceConfirm?.(Math.max(0,this.now()-started));
    } catch (err: any) {
      if (err.details?.dispatch==='notSent') this.clearWrite();
      else if (verifying && (this.pendingWrite || err.code==='UNCONFIRMED_EFFECT' || err.reason==='unconfirmed_edit')) {
        this.pendingWrite??={action:'place',pos:xyz(pos),epoch:ctx.epoch,dimension:ctx.dimension};
        this.bridgeInDoubt=true;
        stop('unconfirmed_edit');
      }
      throw err;
    } finally { try {release?.();} finally {this.clear();} }
    this.guard();
    if (revision!==this.corrections || !bridgeAfterReceipt(this.bridgeView(),m,budget())) stop('changed');
    if (m.primitive==='StairBridge' && !cap) this.confirmedBase=m;
    if (cap) {
      this.confirmedBase=null;
      this.bridgeBrake=false;this.clear(); // Both cells are paid for, and the cap is live.
      try { if (!await this.travel(edge,from)) stop('changed'); } finally {this.clear();}
    } else {
      // For a stair base, this is a retraction to the OLD support, not a step
      // onto the new base. Cap clearance is checked again from the settled pose.
      if (!await this.travel({...edge,stopXz:.075,motion:'walk'},from)) stop('changed');
      this.clear();
      for (let n=0;n<4 && Math.hypot(bot.entity.velocity.x,bot.entity.velocity.z)>.025;n++) await this.tick();
      if (key(this.stance()??{})!==key(edge)) stop('changed');
      this.bridgeBrake=false;this.clear();
    }
  }
  async travel(edge: any,from: any) {
    if (this.pendingWrite) stop('unconfirmed_edit');
    if (edge.waterLanding) {
      const occupied=this.entities();
      const blocked=(a: any,b: any)=>occupied.occupies(b,a);
      if (!naturalWaterLanding(this.t,from,edge,{waterDrop:this.spec.waterDrop,oxygenLevel:this.oxygenLevel(),blocked})) stop('changed');
    }
    if (this.host.advanceVoxel) {
      if (edge.stairJump && !jumpCorridor(this.t,from,edge)) stop('changed');
      this.guard(); this.host.advanceVoxel(edge); this.markInput();
      return key(this.stance()??{})===key(edge);
    }
    return this.motion.travel(edge,from);
  }
  async followWater(edges: any,from: any,{takeContinuation,clearAfter=true}: Record<string, any>={}): Promise<{ reached?: boolean; reason?: any; index?: number }> {
    if (this.pendingWrite) stop('unconfirmed_edit');
    const t=this.t, bot=this.bot, {signal}=this.ctx, revision=this.corrections;
    const pose={width:bot.entity.width??.6,height:bot.entity.height??1.8};
    const bodyPose={...pose,pad:0};
    const chain=[...edges], aimAt=(e: any)=>e.aim??stanceCenter(e);
    const angle=(a: any,b: any)=>Math.atan2(a.x-b.x,a.z-b.z);
    const between=(a: any,b: any)=>Math.atan2(Math.sin(a-b),Math.cos(a-b));
    const origin=(k: any)=>k?chain[k-1]:from;
    let i=0, segment=null, tailCommitted=false, swimPump=false;
    let end=this.now()+Math.max(4500,chain.length*800);
    const fail=(reason: any)=>({reason,index:i});
    const abort=()=>this.clear();
    this.watch.pause();
    signal?.addEventListener('abort',abort,{once:true});
    let succeeded=false;
    try {
      while (i<chain.length) {
        if (signal?.aborted) return fail('interrupted');
        this.guard();
        if (revision!==this.corrections) return fail('correction');
        if (this.motion.hazard()) return fail('hazard_transition');
        if (this.spec.allowWater===false) return fail('changed');
        const p=this.pose()!, vel=bot.entity.velocity??{x:0,y:0,z:0};
        const tail=chain.at(-1);
        if (takeContinuation && !tailCommitted) {
          const prevOrigin=origin(chain.length-1);
          const more=takeContinuation(tail,(next: any)=>{
            if (!eligibleContinuousWater(next)) return false;
            const turn=Math.abs(between(angle(aimAt(prevOrigin),aimAt(tail)),angle(aimAt(tail),aimAt(next))));
            return turn<=1.15 && waterCorridor(t,aimAt(tail),aimAt(next),bodyPose) && !this.occupied(next,tail);
          });
          if (more?.length) {
            const waterMore=[];
            for (const e of more) {
              if (!eligibleContinuousWater(e)) break;
              waterMore.push(e);
            }
            if (waterMore.length) {
              chain.push(...waterMore);
              end+=waterMore.length*800;
            }
          }
        }
        const start=origin(i), edge=chain[i];
        if (segment && this.changeSeq!==segment.seq) {
          if (this.corridorChanged(segment.seq,this.activeCorridor?.bounds)) {
            if (!waterCorridor(t,p,segment.aim,bodyPose)) return fail('changed');
          }
          segment.seq=this.changeSeq;
        }
        if (!segment) {
          const firstAim=aimAt(edge);
          if (!waterCorridor(t,p,firstAim,bodyPose)) {
            return fail(this.entities().blocksSweep(p,firstAim,pose.width,pose.height)?'blocked_entity':'changed');
          }
          if (this.entities().blocksSweep(p,firstAim,pose.width,pose.height)) return fail('blocked_entity');
          const baseHeading=angle(aimAt(start),firstAim);
          let j=i, bestAim=firstAim;
          if (edge.motion==='swim_horiz' && edge.y===start.y) {
            for (let k=i+1;k<Math.min(chain.length,i+6);k++) {
              const cand=chain[k], candAim=aimAt(cand);
              if (cand.y!==start.y || cand.motion!=='swim_horiz') break;
              const prevAim=aimAt(chain[k-1]);
              if (Math.abs(between(baseHeading,angle(prevAim,candAim)))>.85) break;
              if (Math.hypot(candAim.x-p.x,candAim.z-p.z)>6) break;
              if (!waterCorridor(t,p,candAim,bodyPose)) break;
              if (this.entities().blocksSweep(p,candAim,pose.width,pose.height)) break;
              j=k; bestAim=candAim;
            }
          }
          segment={j,aim:bestAim,heading:baseHeading,seq:this.changeSeq};
        }
        const {j,aim}=segment, corner=chain[j], terminal=j===chain.length-1;
        const cellEdge={x:Math.floor(corner.x),y:corner.y,z:Math.floor(corner.z)};
        // Per-tick water volume, body clearance, and entity sweep verification
        if (!t.at(cellEdge).isWaterVolume || !t.hasBodyClearance(cellEdge,corner.y)) return fail('changed');
        const d=Math.hypot(aim.x-p.x,aim.z-p.z);
        const ahead=d>1.8?offset(p,(aim.x-p.x)*1.8/d,0,(aim.z-p.z)*1.8/d):aim;
        if (!sweptBodyClear(t,p,ahead,{...bodyPose,dry:false})) return fail('changed');
        if (this.entities().blocksSweep(p,ahead,pose.width,pose.height)) return fail('blocked_entity');
        // Drift re-verification (vertical and lateral out-of-corridor drift)
        if (p.y<Math.min(start.y,corner.y)-1.35 || p.y>Math.max(start.y,corner.y)+1.35) return fail('changed');
        const sAim=aimAt(start), segDx=aim.x-sAim.x, segDz=aim.z-sAim.z, segLen=Math.hypot(segDx,segDz);
        if (segLen>.05) {
          const lateral=Math.abs((p.x-sAim.x)*(-segDz/segLen)+(p.z-sAim.z)*(segDx/segLen));
          if (lateral>.85 && !waterCorridor(t,p,aim,bodyPose)) return fail('changed');
        }
        const st=this.stance(), shallow=t.surfaceAt(cellEdge), supported=shallow!==null;
        const descend=corner.motion==='swim_down';
        const stopXz=corner.stopXz??STOP_XZ;
        const atHeight=supported ? Math.abs(shallow-p.y)<STOP_Y && bot.entity.onGround!==false
          : (st?.y===Math.floor(corner.y) || !descend && p.y>=corner.y && p.y<corner.y+1);
        const next=chain[j+1];
        if (!terminal && next) {
          const nextAim=aimAt(next);
          const readyNext=(d<.48 || (st && key(st)===key(corner) && d<.6)) &&
            next.y===corner.y && next.motion==='swim_horiz' &&
            waterCorridor(t,p,nextAim,bodyPose) &&
            !this.entities().blocksSweep(p,nextAim,pose.width,pose.height);
          if (readyNext) {
            i=j+1; segment=null; continue;
          }
        }
        if (d<stopXz && atHeight && st) {
          i=j+1; segment=null; continue;
        }
        const horizontal=d>Math.min(.10,stopXz*.6);
        const sw=computeSwimControls(t,p,vel,aim,corner,start.y,{
          width:pose.width,
          height:pose.height,
          eyeHeight:bot.entity.eyeHeight??1.62,
          onGround:bot.entity.onGround===true,
          isInWater:bot.entity.isInWater,
          shallow,
          swimPump,
          d,
          horizontal,
          aquatic:true,
        });
        swimPump=sw.swimPump;
        const jump=!descend && sw.rising;
        const moving=horizontal||jump||descend||supported&&!atHeight;
        const waypoint={...aim,y:shallow??corner.y+(descend?.2:.15)};
        if (terminal && d<=Math.max(stopXz,.35)) tailCommitted=true;
        if (this.now()>=end || this.watch.sample(p,moving,waypoint)) return fail('stuck');
        const bounds=corridorBounds(p,aim,aim,pose.height,pose.width,Math.max(p.y,corner.y));
        this.activeCorridor={bounds,hit:0};
        const seq=this.changeSeq;
        if (horizontal) await this.steer(new Vec3(aim.x-sw.leadX,sw.lookY,aim.z-sw.leadZ));
        if (signal?.aborted) return fail('interrupted');
        this.guard();
        if (revision!==this.corrections) return fail('correction');
        if (seq!==this.changeSeq && this.corridorChanged(seq,bounds)) continue;
        this.control('sprint',false);
        this.control('back',false);
        this.control('forward',horizontal);
        this.control('jump',jump);
        this.control('sneak',sw.sink);
        if (!jump && bot.jumpQueued) bot.jumpQueued=false;
        await this.tick();
      }
      succeeded=true;
      return {reached:true};
    } finally {
      this.activeCorridor=null;
      signal?.removeEventListener('abort',abort);
      if (!succeeded || clearAfter) this.clear();
    }
  }
  async recover(from: any,to: any) {
    if (this.pendingWrite || this.bridgeBrake || typeof this.bot.setControlState!=='function') return false;
    this.clear();
    const p=this.pose()!, c=cell(p);
    const floor=this.t.surfaceAt(c);
    if (floor===null || Math.abs(floor-p.y)>.12 || this.bot.entity.onGround===false) return false;
    // Bias toward the cell centre; only side-step onto a known level support.
    const dx=to.x-from.x,dz=to.z-from.z;
    const side=Math.abs(dx)+Math.abs(dz)===1 ? offset(from,-dz,0,dx) : null;
    const canSide=side && this.t.surfaceAt(side)===from.y &&
      this.t.canStepBetween(from,side) && !this.occupied(side);
    const dest=canSide ? side : c;
    await this.aim(targetPoint(dest,1.62));
    const fwd=Math.hypot(dest.x+.5-p.x,dest.z+.5-p.z)>.08;
    const jmp=this.t.hasBodyClearance(c,p.y+1.25);
    this.bot.setControlState('forward',fwd);
    this.bot.setControlState('jump',jmp);
    if (fwd || jmp) this.inputsSent++;
    try { await this.sleep(100); } finally { this.clear(); }
    return true;
  }
  async step(edge: any,from: any,material: any,checkPlan=()=>{},opts: Record<string, any>={}) {
    if (this.pendingWrite) stop('unconfirmed_edit');
    const hasEdit=Boolean(edge.bridge || edge.toUse?.length || edge.toBreak?.length || edge.toPlace?.length);
    const clearBefore=opts.clearBefore!==false || hasEdit || Boolean(edge.parkour) || edge.medium!==from.medium;
    const clearAfter=opts.clearAfter!==false || hasEdit || Boolean(edge.parkour);
    if (clearBefore) this.clear();
    this.guard();
    checkPlan();
    if (edge.bridge) return this.bridgeStep(edge,from,checkPlan);
    if (edge.parkour) {
      if (!this.spec.allowParkour || edge.parkour.kind==='vault' && !this.spec.allowSprintJump ||
          this.host.advanceVoxel || !this.bot.physics?.simulatePlayer) stop('changed');
      const reason=await this.motion.crossParkour(edge.parkour);
      if (reason) {
        if (reason!=='interrupted') {
          await this.settleParkour();
        }
        stop(reason);
      }
      return;
    }
    if (this.occupied(edge,from)) {
      for (let i=0;i<6 && this.occupied(edge,from);i++) await this.tick();
      if (this.occupied(edge,from)) stop('blocked_entity');
    }
    if (edge.primitive==='diagonal' &&
        !groundCorridor(this.t,{...this.pose(),y:from.y},stanceCenter(edge))) stop('changed');
    let shaftSafe: any, settledOverShaft: any;
    if (edge.motion==='lower_shaft') {
      const cut=edge.toBreak[0], t=this.t, post=t.withChanges(new Map([[key(cut),t.describe('air')]]));
      const blocked=(a: any,b: any)=>this.entities().blocksSweep(a,b);
      shaftSafe=(view=post)=>shaftExit(view,from,blocked,edge.outlet);
      if (!shaftSafe()) stop('changed');
      const aim=stanceCenter(from);
      settledOverShaft=()=>{
        const pose=this.pose()!, v=this.bot.entity.velocity;
        return Math.hypot(pose.x-aim.x,pose.z-aim.z)<=.15 && Math.hypot(v?.x??0,v?.z??0)<=.03;
      };
      if (!settledOverShaft()) {
        if (!await this.motion.recenter(from)) stop('no_pose');
      }
    }
    const support=()=>{
      checkPlan();
      if (shaftSafe && (!settledOverShaft() || !shaftSafe())) stop('changed');
      if (from.medium==='water') {
        if (!this.t.at(from).isWaterVolume || !this.t.hasBodyClearance(from) ||
            edge.support && !this.t.at(edge.support).isSolidFloor) stop('changed');
      } else if (this.t.surfaceAt(from)!==from.y || this.bot.entity.onGround===false ||
          edge.support && !this.t.at(edge.support).isSolidFloor) stop('changed');
    };
    for (const pos of edge.toUse) await this.open(pos,checkPlan);
    for (const pos of edge.toBreak) await this.dig(pos,edge.expected.get(key(pos)),support,edge.digTools?.get(key(pos)));
    if (edge.foothold) await this.placeFoothold(edge,from,checkPlan);
    else for (const pos of edge.toPlace) await this.pillar(pos,material,(t=this.t,ownWrite=null)=>{
      checkPlan();
      const below=t.at(offset(pos,0,-1,0));
      if (!below.loaded || below.fenced || !below.isSolidFloor || below.maxY!==1 ||
          below.isIce || below.isHazard || below.isWater) stop('changed');
      const atPos=t.at(pos);
      if (!atPos.loaded || atPos.fenced || atPos.isHazard || atPos.isWater || atPos.isPointedDripstone ||
          !(atPos.isAir || atPos.isReplaceable)) stop('changed');
      const above1=t.at(offset(pos,0,1,0)), above2=t.at(offset(pos,0,2,0));
      if (!above1.loaded || !above2.loaded || above1.fenced || above2.fenced ||
          above1.isWater || above2.isWater || above1.isHazard || above2.isHazard ||
          above1.isPointedDripstone || above2.isPointedDripstone ||
          t.obstacles(t.bodyBox(pos,pos.y+1.05)).length) stop('changed');
      this.authorize('place',pos,{ terrain: t, allowReplaceable: true, ownWrite });
      if (this.host.body.authoritativeCount(material)<1) stop('missing_scaffold');
      if (this.spec.maxPlace-this.edits.placed<1) stop('edit_budget');
    });
    checkPlan();
    if (shaftSafe && !shaftSafe(this.t)) stop('changed');
    // A dig receipt can legitimately be water or lava. Never walk into it on faith.
    const live=this.t.at(edge);
    if (!live.loaded || live.isHazard || (!this.spec.allowWater && live.isWater) ||
        !this.t.hasBodyClearance(edge) || edge.boxes?.some((box: any)=>this.t.obstacles(box).length)) stop('changed');
    let succeeded=false;
    try {
      const revision=this.corrections;
      if (!await this.travel(edge,from)) {
        if (revision!==this.corrections) stop('correction');
        if (this.motion.hazard()) stop('hazard_transition');
        stop('stuck');
      }
      succeeded=true;
    } finally { if (!succeeded || clearAfter) this.clear(); }
  }
}
