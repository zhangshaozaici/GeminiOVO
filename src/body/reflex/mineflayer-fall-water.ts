import { isDeepStrictEqual } from 'node:util';
import { handSlot } from '../inventory/player-slots.js';
import { computeLookAngles, sendPositionLookSync, sendUseItem } from '../protocol/input-763.js';
import { FallWaterReflex } from './fall-water.js';

// 1.20.1's registry keeps minY/height but discards ultrawarm. Retain the
// server's dimension TYPE table, never infer it from a biome or level name.
export function readDimensionTypes(codec: any) {
  const entries=codec?.value?.['minecraft:dimension_type']?.value?.value?.value?.value;
  const types=new Map();
  for(const entry of Array.isArray(entries)?entries:[]) {
    if(typeof entry?.name?.value!=='string') continue;
    const dimName=entry.name.value.replace(/^minecraft:/,'');
    const elem=entry?.element?.value ?? {};
    const ultraField=elem.ultrawarm;
    if(ultraField?.type!=='byte' || (ultraField.value!==0 && ultraField.value!==1)) continue;
    const ultrawarm=ultraField.value===1;
    const bedField=elem.bed_works;
    const bedWorks=bedField?.type==='byte' && (bedField.value===0 || bedField.value===1)
      ? bedField.value===1
      : (!ultrawarm && dimName!=='the_end' && dimName!=='the_nether');
    const anchorField=elem.respawn_anchor_works;
    const respawnAnchorWorks=anchorField?.type==='byte' && (anchorField.value===0 || anchorField.value===1)
      ? anchorField.value===1
      : (dimName==='the_nether' || ultrawarm);
    types.set(dimName,{ ultrawarm, bedWorks, respawnAnchorWorks });
  }
  return types;
}

const resolveUltrawarm=(v: any)=>typeof v==='object' && v!==null ? v.ultrawarm : v;

const sameStack=(a: any,b: any)=>a?.name===b?.name && a?.count===b?.count && isDeepStrictEqual(a?.nbt??null,b?.nbt??null);
const hasControls=(bot: any)=>['forward','back','left','right','jump','sneak','sprint'].some(k=>
  bot.getControlState?.(k) ?? bot.controlState?.[k]);
const hasFallPhysicsEffect=(bot: any,e: any)=>{
  const effMap=e?.effects;
  if (!effMap || typeof effMap!=='object') return false;
  const reg=bot.registry?.effectsByName;
  const levId=reg?.levitation?.id ?? 25, slowId=reg?.slow_falling?.id ?? 28;
  for (const [k,eff] of Object.entries(effMap) as Array<[string, any]>) {
    const id=eff?.id ?? Number(k);
    const name=typeof eff?.name==='string' ? eff.name.toLowerCase().replace(/^minecraft:/,'') : '';
    if (id===levId || id===slowId || name==='levitation' || name==='slow_falling') return true;
  }
  return false;
};

export class MineflayerFallWater {
  driver: any;
  session: any;
  controller: FallWaterReflex;
  identity: Record<string, any>;
  lease: any;
  swap: any;
  pings: Array<{ at: number; ms: number }>;
  fallPeakY: number | null;
  fallPreempted: boolean;
  tpsAt!: number | null;
  onAbort: any;
  watchdog: any;
  sending: any;

  constructor(driver: any,session?: any) {
    this.driver=driver;
    this.session=session??driver?.session??null;
    this.controller=new FallWaterReflex();
    this.identity={}; // preflight identity, NOT a write capability
    this.lease=null;
    this.swap=null;
    this.pings=[];
    this.fallPeakY=null;
    this.fallPreempted=false;
  }

  reset(reason?: any) {
    this.interrupt(reason);
    this.controller=new FallWaterReflex();
    this.identity={};
    this.pings=[];
    this.tpsAt=null;
    this.fallPeakY=null;
    this.fallPreempted=false;
  }

  ping(packet: any,now: any) {
    const {bot}=this.session;
    const uuid=bot.player?.uuid ?? bot._client.uuid;
    if(!uuid || !packet.action?.update_latency) return;
    const ms=packet.data?.find((p: any)=>p.uuid===uuid)?.latency;
    if(!Number.isFinite(ms) || ms<0) return;
    this.pings.push({at:now,ms});
    if(this.pings.length>4)this.pings.shift();
  }

  timing(now: any) {
    const d=this.driver, t=d.telemetryData, p=this.pings.at(-1);
    // player_info latency updates may be 30 seconds apart. Neither an
    // unrefreshed player.ping nor client Hz is a server timing sample.
    if(!p || now<p.at || now-p.at>35000 || this.tpsAt==null || now<this.tpsAt || now-this.tpsAt>2500 ||
      !t.serverTpsSamples.length || t.tickDeltas.length<5) return null;
    const deltas=t.tickDeltas.slice(-20).sort((a: any,b: any)=>a-b);
    if(deltas[0]<20 || deltas.at(-1)>120) return null; // stalled/catching-up simulation
    const tps=Math.min(...t.serverTpsSamples.slice(-3));
    if(!(tps>0 && tps<=20))return null;
    const rtt=Math.max(...this.pings.filter(p=>now-p.at<=35000).map(p=>p.ms));
    const scope={epoch:d.epoch,dimension:this.session.bot.game.dimension};
    let bound=null;
    try { bound=d.getFallWaterTimingEnvelope?.({...scope,now,server_tps:tps,ping_ms:rtt}); }
    catch { /* An unavailable host clock cannot tighten the measured fallback. */ }
    // A local host with synchronized server timing may supply an upper bound
    // for the candidate ticks, never a predicted average or a previous epoch.
    const calibrated=bound?.epoch===scope.epoch && bound.dimension===scope.dimension &&
      Number.isFinite(bound.sampleAt) && now>=bound.sampleAt && now-bound.sampleAt<=2000 &&
      [bound.jitterMs,bound.phaseMs].every(ms=>Number.isFinite(ms)&&ms>=0);
    return {...scope,sampleAt:now,server_tps:tps,ping_ms:rtt,
      clientTickP95Ms:deltas[Math.ceil(deltas.length*.95)-1],
      // With no synchronized server clock, budget the entire unknown tick phase.
      // No assumption of a symmetric link: uplink may consume the whole RTT.
      jitterMs:(calibrated?bound.jitterMs:rtt/2)+Math.max(50-deltas[0],deltas.at(-1)-50),
      phaseMs:calibrated?bound.phaseMs:1000/tps};
  }

  idle(duringUse=false) {
    const d=this.driver,s=this.session,b=s.bot,e=b.entity;
    const ultrawarm=resolveUltrawarm(s.ultrawarm);
    return d.session===s && !s.ended && s.gate?.done && d.autonomy.fallWaterReflex===true &&
      !d.stopLatch.halted && !d.controls.signal.aborted && ultrawarm===false &&
      s.dimensionType===b.game.dimension && s.fallWaterLevel===s.dimensionType && b.game.gameMode==='survival' &&
      !s.activeWrite && !d.pending.size && !d.prepared && !s.combat && !s.shieldRaised &&
      !b.currentWindow && !b.inventory.selectedItem && !d.ledger.inventoryStateStale &&
      !b.targetDigBlock && (!b.usingHeldItem || duringUse) && !b.vehicle && !e.elytraFlying &&
      !e.isInLava && !e.isInWeb && !hasFallPhysicsEffect(b,e) &&
      !hasControls(b) && !b.jumpQueued;
  }

  valid(duringUse=false) {
    try { return this.idle(duringUse) && !!this.lease && !this.lease.signal.aborted &&
      this.lease.guard()!==false; } catch { return false; }
  }

  acquire() {
    if(!this.idle())return false;
    if(!this.lease) {
      const d=this.driver,scope={epoch:d.epoch,stopGeneration:d.stopGeneration};
      try {
        this.lease=d.tryAcquireFallWaterLease ? d.tryAcquireFallWaterLease(scope) :
          d.navigationPort?.tryAcquireFallWaterLease?.(scope);
      } catch {return false;} // the actual arbiter can decline a busy or dirty slot
      if(!this.lease)return false;
      this.onAbort=()=>this.interrupt('lease_revoked');
      this.lease.signal.addEventListener('abort',this.onAbort,{once:true});
    }
    return this.valid();
  }

  finish(report: any) {
    const lease=this.lease;
    if(!lease)return;
    clearTimeout(this.watchdog);this.watchdog=null;
    lease.signal.removeEventListener('abort',this.onAbort);
    this.lease=null;
    if(this.swap && !this.swapConfirmed()) {
      // An unanswered inventory swap may still execute on the server.
      report={...report,action:'incomplete',effects:'unknown',reason:'bucket_swap_unconfirmed'};
    }
    this.swap=null;
    this.driver.lastFallWaterReport=report;
    lease.release(report);
  }

  interrupt(reason?: any) {
    this.controller.interrupt(reason);
    this.finish(this.controller.report());
  }

  canWrite(pos: any,kind: any) {
    const d=this.driver, p=d.navigationPort, dimension=this.session.bot.game.dimension;
    const request={pos,dimension,action:kind==='pour'?'place':'dig',isTargetEmpty:kind==='pour'};
    const samePortPolicy=p && p.blockPolicy===d.blockPolicy && p.profile===d.profile.name;
    return d.blockPolicy.checkWrite({...request,worldProfile:d.profile.name}).allowed &&
      (!p || samePortPolicy || p.blockPolicy?.checkWrite({...request,worldProfile:p.profile}).allowed===true);
  }

  swapConfirmed() {
    if(!this.swap)return true;
    const {src,dst,previous,seq}=this.swap, ledger=this.driver.ledger;
    return ledger.item(dst)?.seq>seq && ledger.item(dst)?.name==='water_bucket' &&
      ledger.item(dst)?.count===1 && sameStack(ledger.item(src),previous);
  }

  prepare({slot,cell}: Record<string, any>) {
    if(!this.acquire()) return 'notSent';
    const {bot}=this.session, ledger=this.driver.ledger, selected=handSlot(bot);
    const item=ledger.item(slot);
    if(item?.name!=='water_bucket' || item.count!==1 || !sameStack(bot.inventory.slots[slot],item) ||
      !Number.isInteger(selected))return 'notSent';
    if(slot>=36 && slot<=44) {
      if(slot!==selected) {
        // We verify the actual packet, not the optimistic local quickBarSlot.
        const result=this.capture('held_item_slot',()=>bot.setQuickBarSlot(slot-36));
        if(result!=='sent')return 'notSent';
      }
      return 'sent';
    }
    if(slot<9 || slot>35 || !sameStack(bot.inventory.slots[selected],ledger.item(selected)))return 'notSent';
    this.swap={src:slot,dst:selected,previous:ledger.item(selected),seq:ledger.seq};
    // One vanilla number-key swap. As in Mineflayer's _syncWindow, an obsolete
    // state ID requests full server reconciliation, without an optimistic edit.
    const result=this.capture('window_click',()=>bot._client.write('window_click',{
      windowId:0,stateId:-1,slot,mouseButton:selected-36,mode:2,changedSlots:[],cursorItem:{present:false},
    }));
    if(result==='notSent')this.swap=null;
    return result;
  }

  // The client writer wrapper records acceptance. The gate is open only in
  // this synchronous call, never for unrelated/delayed Mineflayer callbacks.
  capture(type: any,send: any) {
    if(!this.valid())return 'notSent';
    const cap=this.sending={type,outcome:'notSent'};
    try { send(); } catch { /* the wrapper distinguishes before/after write */ }
    finally {this.sending=null;}
    return cap.outcome;
  }

  write(raw: any,type: any,data: any,rest: any) {
    const cap=this.sending;
    if(!cap || cap.type!==type || cap.outcome!=='notSent')return false;
    // activateItem sets usingHeldItem immediately before the single use packet.
    if(!this.valid(type==='use_item'))return false;
    cap.outcome='unknown';
    const accepted=raw(type,data,...rest);
    cap.outcome=accepted===false?'notSent':'sent';
    if(accepted!==false)this.lease?.markFirstInput?.();
    return accepted;
  }

  use({kind,cell,aim,slot,recheck}: Record<string, any>,frame: any) {
    if(!this.acquire() || !this.swapConfirmed() || !recheck(Date.now))return 'notSent';
    const {bot}=this.session, e=bot.entity, ledger=this.driver.ledger;
    const expected=kind==='pour'?'water_bucket':'bucket';
    const held=()=>handSlot(bot)===slot && ledger.item(slot)?.name===expected && ledger.item(slot)?.count===1 &&
      bot.heldItem?.name===expected && bot.heldItem?.count===1;
    if(!held() || typeof bot.activateItem!=='function')return 'notSent';
    if(kind==='pour')this.swap=null;
    const p=e.position,dx=aim.x-p.x,dz=aim.z-p.z,dy=aim.y-(p.y+(e.eyeHeight??1.62));
    const poseUnchanged=()=>['x','y','z'].every(axis=>e.position[axis]===frame.position[axis]) &&
      (e.eyeHeight??1.62)===frame.eyeHeight && (e.onGround===true)===frame.onGround;
    if(!poseUnchanged() || !(dy<0) || Math.hypot(dx,dy,dz)>4)return 'notSent';
    const {yaw,pitch}=computeLookAngles({x:p.x,y:p.y+(e.eyeHeight??1.62),z:p.z},aim);
    // Typed 1.20.1 bucket uses the server's ray, not block_place. TCP order:
    // pin selected hand, send this physics step's feet AND ray, then use once.
    if(this.capture('held_item_slot',()=>bot._client.write('held_item_slot',{slotId:slot-36}))!=='sent')return 'notSent';
    if(this.capture('position_look',()=>sendPositionLookSync(bot,{position:p,yaw,pitch,onGround:e.onGround===true}))!=='sent')return 'notSent';
    if(!held() || !poseUnchanged() || !this.valid())return 'notSent';
    return this.capture('use_item',()=>sendUseItem(bot,{hand:0,instant:true}));
  }

  tick(now: any) {
    const d=this.driver,s=this.session,b=s.bot,e=b.entity;
    if(!e?.position || !e.velocity) {
      if(this.lease)this.interrupt('physics_unavailable');
      this.fallPeakY=null;
      this.fallPreempted=false;
      return;
    }
    const enabled=d.autonomy?.fallWaterReflex;
    let ultrawarmCached: any;
    let ultrawarmLoaded=false;
    const getUltrawarm=()=>{
      if (ultrawarmLoaded) return ultrawarmCached;
      ultrawarmLoaded=true;
      const rawUltra=s.ultrawarm!==undefined
        ? s.ultrawarm
        : (typeof d.isUltrawarm==='function' ? d.isUltrawarm() : null);
      if (rawUltra!==null) {
        ultrawarmCached=resolveUltrawarm(rawUltra);
      } else if (typeof d.isUltrawarm!=='function' && enabled!==false && typeof d.snapshot==='function') {
        ultrawarmCached=resolveUltrawarm(d.snapshot()?.ultrawarm);
      } else {
        ultrawarmCached=null;
      }
      return ultrawarmCached;
    };
    const findWaterBucketSlot=()=>{
      if (d.ledger?.slots) {
        const hs=handSlot(b), hi=d.ledger.item(hs);
        if (this.swapConfirmed() && sameStack(hi,b.heldItem) && hi?.name==='water_bucket' && hi?.count===1) return hs;
        let found: number | undefined;
        for (const [slot,v] of d.ledger.slots) {
          if (slot<9 || slot>44 || v?.name!=='water_bucket' || v?.count!==1) continue;
          if (b.inventory?.slots && !sameStack(b.inventory.slots[slot],v)) continue;
          found=slot;
          if (slot>=36) break;
        }
        return found;
      }
      const hs=handSlot(b);
      if (b.heldItem?.name==='water_bucket' && (b.heldItem.count ?? 1)===1) return hs;
      const invSlots=b.inventory?.slots;
      if (Array.isArray(invSlots)) {
        let found: number | undefined;
        for (let slot=9; slot<=44; slot++) {
          const item=invSlots[slot];
          if (item?.name==='water_bucket' && (item.count ?? 1)===1) {
            found=slot;
            if (slot>=36) break;
          }
        }
        return found;
      }
      return undefined;
    };
    const halted=Boolean(d.halted || d.stopLatch?.halted);
    if(e.onGround===true || e.isInWater || e.isInLava || e.elytraFlying) {
      this.fallPeakY=e.position.y;
      this.fallPreempted=false;
    } else {
      if(this.fallPeakY==null || e.position.y>this.fallPeakY) this.fallPeakY=e.position.y;
      const fallDistance=this.fallPeakY!-e.position.y;
      if(fallDistance>3.0 && e.velocity.y<-0.35 && enabled!==false && !halted && !this.lease &&
          !e.isInWater && !e.isInLava && !this.fallPreempted && getUltrawarm()===false &&
          findWaterBucketSlot()!==undefined) {
        this.fallPreempted=true;
        d.navigationPort?.requestFallWaterPreempt?.({
          epoch: d.epoch ?? 0,
          fallDistance,
          velocityY: e.velocity.y,
          position: { x: e.position.x, y: e.position.y, z: e.position.z },
          controlsHeld: hasControls(b),
          now,
        });
      }
    }
    if(!s.gate?.done) {
      if(this.lease)this.interrupt('physics_unavailable');
      return;
    }
    const ultrawarm=getUltrawarm();
    const heldSlot=enabled?handSlot(b):null, held=enabled?d.ledger?.item(heldSlot):null;
    const heldName=enabled && this.swapConfirmed() && sameStack(held,b.heldItem)?held?.name:null;
    let bucketSlot;
    if(enabled && d.ledger?.slots) {
      if(heldName==='water_bucket')bucketSlot=heldSlot;
      else for(const [slot,v] of d.ledger.slots) {
        if(slot<9 || slot>44 || v.name!=='water_bucket' || v.count!==1 || !sameStack(b.inventory?.slots?.[slot],v))continue;
        bucketSlot=slot;
        if(slot>=36)break;
      }
    }
    const dim=b.game?.dimension,frame={now,epoch:d.epoch,dimension:dim,ultrawarm,
      position:{x:e.position.x,y:e.position.y,z:e.position.z},velocity:{x:e.velocity.x,y:e.velocity.y,z:e.velocity.z},
      onGround:e.onGround===true,eyeHeight:e.eyeHeight??1.62,health:b.health,
      enabled,owner:this.identity,allowed:this.lease?this.valid():enabled && this.idle() && !e.isInWater,
      heldSlot,bucketSlot,heldName,timing:enabled?this.timing(now):null};
    let snapshot;
    const report=this.controller.tick(frame,{
      blockAt:(pos: any)=>(snapshot??=d.worldSnapshot({epoch:d.epoch,dimension:dim})).readCell(pos).state==='known'?d.rawBlock(pos):null,
      canWrite:(pos: any,kind: any)=>this.canWrite(pos,kind), prepare:(p: any)=>this.prepare(p),use:(p: any)=>this.use(p,frame),
    });
    if(!report.pending)this.finish(report);
    else if(this.lease) {
      if(this.watchdog)this.watchdog.refresh();
      else this.watchdog=setTimeout(()=>this.interrupt('physics_stalled'),500).unref();
    }
    return report;
  }
}
