import { Vec3 } from 'vec3';
import { createRequire } from 'node:module';
import { cell, key, offset, distance } from './terrain.js';
import { EntityIndex, shaftExit } from './movements.js';
import { STOP_XZ, STOP_Y, WorldGeometry } from './work-geometry.js';
import { corridorBounds, elevationCorridor, footprintCorridor, footprintSupports, groundCorridor, groundMotion,
  jumpCorridor, sweptBodyClear } from './corridor.js';
import { forecastBankApproach, forecastBankStep, forecastParkour, forecastRunUpHop, verifyParkour } from './parkour.js';
import { planBreathEscape } from '../reflex/breath-plan.js';
import { isEyeSubmerged, resolveRemainingAirMs } from '../world/work-quote.js';

const require=createRequire(import.meta.url);
const {PlayerState}=createRequire(require.resolve('mineflayer/package.json'))('prismarine-physics');
const center=p=>offset(p,.5,0,.5);
const standing={width:.6,height:1.8};
const sides=[[1,0],[-1,0],[0,1],[0,-1]];
const wetMotion=m=>m.startsWith('swim')||m==='dive';
const horizontal=(a,b)=>Math.hypot(a.x-b.x,a.z-b.z);
const angle=(a,b)=>Math.atan2(a.x-b.x,a.z-b.z);
const between=(a,b)=>Math.atan2(Math.sin(a-b),Math.cos(a-b));
const aimAt=e=>e.aim??center(e);
const smooth=(a,b,c)=>Math.abs(between(angle(aimAt(a),aimAt(b)),angle(aimAt(b),aimAt(c))))<=.9;
const withMedium=(pos,medium)=>Object.defineProperty(pos,'medium',{value:medium,enumerable:false,configurable:true});

export function computeSwimControls(t,p,vel,aim,edge,startY,{width=.6,height=1.8,eyeHeight=1.62,onGround=false,isInWater=false,shallow=null,swimPump=false,d,horizontal=true,aquatic=true}={}) {
  const supported=shallow!==null, descend=edge.motion==='swim_down'||edge.motion==='dive';
  const wading=supported && Math.abs(edge.y-startY)<.09 && onGround===true;
  const ceilingPad=Math.max(.251,Math.max(0,vel.y)*2.5+.14);
  const ceilingClear=!t.obstacles(t.bodyBoxAt(offset(p,0,ceilingPad,0),width,height)).length;
  const ceilingTight=aquatic && !supported && edge.motion==='swim_horiz' &&
    t.obstacles(t.bodyBoxAt({x:p.x,y:edge.y+.25,z:p.z},width,height)).length>0;
  const nextPump=ceilingTight ? (p.y<=edge.y-.55 ? true : (p.y>=edge.y || !ceilingClear ? false : swimPump)) : false;
  const horizCeilingClear=!aquatic || edge.motion!=='swim_horiz' || supported ||
    !t.obstacles(t.bodyBoxAt(offset(aim,0,Math.max(p.y,edge.y)-aim.y+ceilingPad,0),width,height)).length;
  const rising=aquatic && !wading && ceilingClear && (
    edge.motion==='swim_up' ? p.y<edge.y+(supported&&d<STOP_XZ?-.08:.18) :
    edge.motion==='swim_horiz' && (ceilingTight
      ? nextPump
      : p.y<edge.y+(supported&&d<STOP_XZ?-.08:(horizCeilingClear?.18:-.06)) && (horizCeilingClear || p.y<edge.y-.06)));
  const targetWaterY=shallow??edge.y;
  const inWaterNow=Boolean(isInWater || t.at(p).isWaterVolume);
  const sink=descend && inWaterNow && (!supported || p.y>targetWaterY+.05) && p.y>targetWaterY+.08 &&
    (d<=.45 || !horizontal || p.y>targetWaterY+.35);
  let leadX=aquatic?vel.x*2:0, leadZ=aquatic?vel.z*2:0;
  if (aquatic) {
    const lMag=Math.hypot(leadX,leadZ), maxLead=d*.5;
    if (lMag>maxLead && lMag>0) { const s=maxLead/lMag; leadX*=s; leadZ*=s; }
  }
  const eyeY=p.y+eyeHeight;
  const lookY=descend ? Math.min(eyeY,targetWaterY+eyeHeight*.5) : eyeY;
  return { ceilingClear, swimPump: nextPump, rising, sink, leadX, leadZ, lookY, descend };
}

export function isStableWaterExit(t,entity,motion=null,opts={}) {
  const feet=entity?.position;
  if (!t || !feet) return false;
  const eyeHeight=entity.eyeHeight??1.62;
  const eye=motion?.eye?motion.eye(feet):offset(feet,0,eyeHeight,0);
  if (!t.breathable(eye)) return false;
  if (motion && (!entity || entity===motion.entity)) {
    if (motion.hazard?.({checkAir:false})!==null) return false;
  } else {
    const footBlock=t.at(feet), headBlock=t.at(eye);
    if (footBlock.isLava || headBlock.isLava || entity.isInLava ||
        ['fire','soul_fire'].includes(footBlock.name) || ['fire','soul_fire'].includes(headBlock.name) ||
        headBlock.isFullBlock) return false;
  }
  const c=cell(feet), atFeet=t.at(c), below=offset(c,0,-1,0);
  if (!atFeet.loaded || atFeet.isLava || atFeet.isHazard) return false;
  const inWater=motion?.waterCell
    ? motion.waterCell(feet)
    : (atFeet.isWaterVolume ? c : (feet.y-c.y<.25 && t.at(below).isWaterVolume ? below : null));
  if (!inWater) {
    const surface=t.surfaceAt(c);
    return !atFeet.isWaterVolume && entity.onGround!==false && surface!==null && Math.abs(feet.y-surface)<=.15;
  }
  if (opts.dryOnly) return false;
  const bedY=t.surfaceAt(inWater);
  if (bedY!==null && t.breathable(offset(feet,0,bedY-feet.y+eyeHeight,0))) return true;

  const ox=opts.oxygenLevel ?? (motion?.oxygenLevel ? motion.oxygenLevel() : motion?.bot?.oxygenLevel ?? entity.oxygenLevel);
  const recovering=Boolean(opts.recovering ?? motion?.isOxygenRecovering?.() ?? entity?.oxygenRecovering);
  if (!Number.isFinite(ox) || (ox<18 && !(ox>=12 && recovering))) return false;
  const surfY=t.waterSurface?.(inWater) ?? (inWater.y+8/9);
  const width=entity.width??.6, height=entity.height??1.8;
  const treadBox=t.bodyBoxAt({x:feet.x,y:Math.max(feet.y,surfY-.5),z:feet.z},width,height);
  if (t.obstacles(treadBox).length) return false;
  const up1=t.at(offset(inWater,0,1,0)), up2=t.at(offset(inWater,0,2,0));
  return Boolean(up1.loaded && !up1.fenced && !up1.isWaterVolume && !up1.isLava && !up1.isHazard && !up1.shapes?.length &&
    up2.loaded && !up2.fenced && !up2.isLava && !up2.isHazard && !up2.shapes?.length);
}

export class Locomotion {
  constructor(ex) {
    this.ex=ex; this.t=ex.t; this.bot=ex.bot;
    this.source=ex.source ?? ex.host?.body ?? ex.t?.source ?? null;
  }
  get entity() { return this.bot.entity; }
  get feet() { return this.entity.position; }
  eye(p=this.feet) { return offset(p,0,this.entity.eyeHeight??1.62,0); }
  waterCell(p=this.feet) {
    const c=cell(p), below=offset(c,0,-1,0);
    if (this.t.at(c).isWaterVolume) return c;
    if (p.y-c.y<.25 && this.t.at(below).isWaterVolume) return below;
    return null;
  }
  stance() {
    const observed=this.feet, c=cell(observed), t=this.t;
    // Legacy discrete walkTo reports a voxel, not the physical centre of
    // the body. Check that voxel at its centre without changing its report.
    const discrete=this.ex.host?.advanceVoxel && this.ex.ctx?.walkSummary && observed.x===c.x && observed.z===c.z;
    const p=discrete?{...center(c),y:observed.y}:observed;
    if (this.entity.onGround!==false) {
      const supported=footprintSupports(t,p,standing);
      if (supported.length) {
        const graph=supported.map(({stand})=>stand).filter(s=>t.surfaceAt(s)===s.y);
        const here=graph.find(s=>s.x===c.x && s.z===c.z);
        if (here) return withMedium(here,t.at(here).isWaterVolume?'water':'ground');
        graph.sort((a,b)=>distance(center(a),p)-distance(center(b),p));
        const takeUp=graph.find(s=>footprintCorridor(t,{...p,y:s.y},center(s),standing) ||
          (Math.abs(p.y-s.y)<=.08 && groundCorridor(t,{...p,y:s.y},center(s),{...standing,pad:0,allowIce:true})));
        if (takeUp) return withMedium({...takeUp,feet:{x:p.x,y:p.y,z:p.z},recenter:true},t.at(takeUp).isWaterVolume?'water':'ground');
      }
    }
    const wet=this.waterCell(p);
    if (wet && this.t.hasBodyClearance(wet)) return withMedium(wet,'water');
    return this.t.at(c).isClimbable && this.t.hasBodyClearance(c)
      ? withMedium(c,this.t.surfaceAt(c)===c.y?'ground':'climb')
      : null;
  }

  // Do not give the planner a shifted origin: move back over the same top,
  // under sneak, and wait for observed support and braking in the graph cell.
  async recenter(stance) {
    const {ex,t}=this, revision=ex.corrections, aim=center(stance), end=ex.now()+1500, {signal}=ex.ctx;
    const pose=standing;
    const abort=()=>ex.clear();
    signal?.addEventListener('abort',abort,{once:true});
    ex.watch.pause();
    let settleTick=false;
    try {
      for (;;) {
        ex.guard();
        const p=this.feet, v=this.entity.velocity??{x:0,z:0}, st=this.stance();
        if (signal?.aborted || revision!==ex.corrections || this.hazard() ||
            Math.abs(p.y-stance.y)>.025 || t.surfaceAt(stance)!==stance.y) return false;
        const d=horizontal(p,aim), speed=Math.hypot(v.x,v.z), feet={...p,y:stance.y};
        const coast=footprintSupports(t,feet,pose).some(s=>s.ice)?10:2.25;
        const brake=offset(feet,v.x*coast,0,v.z*coast);
        if (!footprintCorridor(t,feet,aim,pose) || !footprintCorridor(t,feet,brake,pose) ||
            ex.entities().blocksSweep(feet,aim,pose.width,pose.height) ||
            ex.entities().blocksSweep(feet,brake,pose.width,pose.height)) return false;
        if (!st) {
          // At zero initial vertical speed, the first physics tick may drop
          // onGround before gravity collides with the very same support.
          if (settleTick || this.entity.onGround!==false || Math.abs(p.y-stance.y)>1e-5 ||
              !(v.y<=0 && v.y>=-.09)) return false;
          settleTick=true;ex.control('forward',false);
          await ex.tick();continue;
        }
        if (!st.recenter && key(st)===key(stance) && d<.15 && speed<.03) return true;
        const forward=d>.11 && (d>horizontal(feet,brake)+.045 || speed<.015);
        if (ex.now()>=end || ex.watch.sample(p,forward,aim)) return false;
        const seq=ex.changeSeq;
        if (forward) await ex.steer(new Vec3(aim.x,this.eye().y,aim.z));
        if (signal?.aborted || revision!==ex.corrections) return false;
        if (seq!==ex.changeSeq) continue;
        ex.control('back',false);ex.control('sprint',false);ex.control('jump',false);
        if (this.bot.jumpQueued) this.bot.jumpQueued=false;
        ex.control('sneak',true);ex.control('forward',forward);
        await ex.tick();
      }
    } finally {signal?.removeEventListener('abort',abort);ex.clear();}
  }
  oxygenLevel() { return this.source?.ownOxygenLevel ? this.source.ownOxygenLevel() : this.bot.oxygenLevel; }
  airSupply() {
    return this.source?.ownAirSupply ? this.source.ownAirSupply() :
      this.source?.session?.airSupply ?? this.source?.airSupply ?? this.bot?.airSupply ?? this.entity?.airSupply ?? null;
  }
  breathState(inWater=Boolean(this.entity.isInWater || this.waterCell())) {
    const ox=this.oxygenLevel();
    const air=this.airSupply() ?? (Number.isFinite(ox) ? ox*15 : null);
    if (!Number.isFinite(air)) return 'stable';
    if (isEyeSubmerged(this.t,this.eye())) return air<=150 ? 'danger' : 'stable';
    return inWater && this.t.breathable(this.eye()) && air<270 ? 'recovering' : 'stable';
  }
  drowningPaths(start=this.waterCell(),limit=1) {
    if(!start)return {air:[],ascent:null};
    const safeOnly=this.ex?.spec?.mode==='safe' || Boolean(this.source?.stopLatch?.halted);
    const plan=planBreathEscape(this.t,{
      feet:this.feet,
      eye:this.eye(),
      eyeHeight:this.entity.eyeHeight??1.62,
      width:this.entity.width??.6,
      height:this.entity.height??1.8,
      onGround:this.entity.onGround,
      oxygenLevel:this.oxygenLevel(),
      airSupply:this.airSupply(),
      bot:this.bot,
    },{
      start,
      limit:Math.max(limit,4),
      safeOnly,
    });
    this.lastBreathPlan=plan;
    const air=plan.candidates.filter(c=>!c.requiresDig).slice(0,limit);
    return {air,ascent:plan.ascentOnly};
  }
  airRoute(start=this.waterCell()) {
    return this.drowningPaths(start).air[0]?.route??null;
  }
  hazard({checkAir=true,breathPlan}={}) {
    const eye=this.eye();
    const foot=this.t.at(this.feet), head=this.t.at(eye);
    if (foot.isLava || head.isLava || this.entity.isInLava) return 'lava';
    if ([foot.name,head.name].some(n=>n==='fire'||n==='soul_fire')) return 'fire';
    if (head.isFullBlock) return 'suffocation';
    const ox=this.oxygenLevel();
    const airSupply=this.airSupply();
    if (isEyeSubmerged(this.t,eye) && (Number.isFinite(airSupply) ? airSupply<=150 : Number.isFinite(ox) && ox<=10)) {
      if (!checkAir) return (Number.isFinite(airSupply) ? airSupply<=120 : ox<=8) ? 'drowning' : null;
      if (Number.isFinite(airSupply) ? airSupply<=45 : ox<=3) return 'drowning';
      const exit=breathPlan ? breathPlan().candidates.find(c=>!c.requiresDig) : this.drowningPaths().air[0];
      if (!exit) return 'drowning';
      if (Number.isFinite(airSupply) ? airSupply<=120 : ox<=8) {
        const remMs=resolveRemainingAirMs({airSupply,oxygenLevel:ox});
        if (exit.ms+750>=remMs) return 'drowning';
      }
    }
    return null;
  }
  findHazardExit(hazard,exclude=null) {
    const t=this.t;
    if (hazard==='drowning') {
      const route=this.airRoute();
      if (!route) return null;
      const dest=route.at(-1) ?? this.waterCell();
      if (!dest) return null;
      return {pos:{x:dest.x,y:dest.y,z:dest.z},y:dest.y,motion:route.at(-1)?.motion ?? 'swim_up'};
    }
    const from=cell(this.feet), pose=WorldGeometry.pose(this.entity);
    const origin=new Set(t.obstacles(t.bodyBoxAt(pose.feet,pose.width,pose.height)).map(h=>key(h.pos)));
    const permitted=(b,pos)=>!b.length || b.every(h=>origin.has(key(h.pos)) && !pos(h));
    const occupied=this.ex?.occupied
      ? (p,f)=>this.ex.occupied(p,f)
      : (()=>{ const idx=new EntityIndex(this.bot.entities,this.bot.entity); return (p,f)=>idx.occupies(p,f); })();
    const waterAllowed=hazard==='lava' || hazard==='fire';
    for (const dy of [0,1,-1]) for (const [x,z] of sides) {
      const target=offset(from,x,dy,z);
      if (exclude?.has(key(target))) continue;
      const cellBlock=t.at(target), surface=t.surfaceAt(target);
      let y=null, motion='escape';
      if (cellBlock.isWaterVolume) {
        if ((waterAllowed || surface!==null) && t.hasBodyClearance(target,target.y) && t.breathable(this.eye(center(target)))) {
          y=target.y;
          motion=dy>0?'swim_up':dy<0?'swim_down':'swim_horiz';
        }
      } else if (surface!==null && t.breathable(this.eye({...target,y:surface}))) {
        y=surface;
        motion='escape';
      }
      if (y===null || y-this.feet.y>1.25 || this.feet.y-y>1.5) continue;
      const edge={...target,y,motion};
      if (occupied(edge,from) || !t.transitionBoxes({...from,y:this.feet.y},edge).every(b=>
        permitted(t.obstacles(b),h=>t.obstacles(t.bodyBox(edge)).some(q=>key(q.pos)===key(h.pos))))) continue;
      return {pos:{x:target.x,y:target.y,z:target.z},y,motion};
    }
    return null;
  }
  async treadSurface(endMs) {
    const now=()=>(typeof this.ex?.now==='function'?this.ex.now():performance.now());
    const deadline=endMs??(this.ex?.ctx?.deadlineMs??now()+4000);
    let breathableTicks=0;
    try {
      this.ex.guard?.();
      while (now()<deadline && this.waterCell() && !isStableWaterExit(this.t,this.entity,this,{dryOnly:true})) {
        this.ex.guard?.();
        const dry=this.drowningPaths().air.find(p=>p.motion==='escape' || p.route?.at(-1)?.motion==='escape');
        if (dry?.route?.length) {
          for (const edge of dry.route) {
            const from=this.stance();
            if (!from || !await this.travel(edge,from,{emergency:true})) break;
            if (isStableWaterExit(this.t,this.entity,this,{dryOnly:true})) return {recovered:true,escapedDry:true};
          }
          if (isStableWaterExit(this.t,this.entity,this,{dryOnly:true})) return {recovered:true,escapedDry:true};
        }
        const wc=this.waterCell();
        if (!wc) break;
        const surfaceY=this.t.waterSurface(wc)??(wc.y+.88);
        const eyeBreathable=this.t.breathable(this.eye());
        const vy=this.entity.velocity?.y??0;
        for (const k of ['forward','back','left','right','sprint','sneak']) this.ex.control(k,false);
        const holdJump=!eyeBreathable || this.feet.y<surfaceY-.65 || vy<-.02;
        this.ex.control('jump',holdJump);
        if (!holdJump && this.bot.jumpQueued) this.bot.jumpQueued=false;
        await this.ex.tick();
        const eyeOk=this.t.breathable(this.eye());
        const vyAfter=this.entity.velocity?.y??0;
        if (eyeOk && vyAfter>=-.02) breathableTicks++;
        else breathableTicks=0;
        const ox=this.oxygenLevel();
        if (eyeOk && vyAfter>=-.02 && (Number.isFinite(ox)?ox>=20:breathableTicks>=15)) {
          return {recovered:true,escapedDry:false};
        }
      }
      return {recovered:false,escapedDry:isStableWaterExit(this.t,this.entity,this,{dryOnly:true})};
    } finally {
      this.ex.clear?.();
    }
  }
  async escape(hazard) {
    const {ex,t}=this;
    if (hazard==='drowning') {
      try {
        for (let attempt=0;attempt<4;attempt++) {
          const {air,ascent}=this.drowningPaths();
          const route=(air[0]??ascent)?.route;
          if (!route) return false;
          if (!route.length) return isStableWaterExit(t,this.entity,this);
          let from=this.stance(), reroute=false;
          if (!from) return false;
          const startY=from.y;
          const hasDryExit=route.at(-1)?.motion==='escape';
          for (const edge of route) {
            if (!await this.travel(edge,from,{emergency:true})) {reroute=true;break;}
            from=this.stance();
            if (!from) return false;
            const current=this.hazard({checkAir:false});
            if(current && current!==hazard)return false;
            if(!hasDryExit && isStableWaterExit(t,this.entity,this)) return true;
          }
          if (isStableWaterExit(t,this.entity,this)) return true;
          if (!reroute && from.y<=startY && !this.drowningPaths().air[0]?.route?.length) return false;
        }
        return isStableWaterExit(t,this.entity,this);
      } finally {ex.clear();}
    }
    const from=cell(this.feet), tried=new Set();
    for (;;) {
      const exit=this.findHazardExit(hazard,tried);
      if (!exit) return false;
      const k=key(exit.pos);
      if (tried.has(k)) return false;
      tried.add(k);
      const edge={...exit.pos,y:exit.y,motion:exit.motion};
      try {if (await this.travel(edge,from,{emergency:true})) return !this.hazard();}
      finally {ex.clear();}
      if (!this.hazard()) return !!this.stance();
    }
  }
  async travel(edge,from,{emergency=false}={}) {
    if (edge.motion==='lower_shaft') {
      // The block receipt removed our support; let gravity lower us with
      // no movement keys. Never steer toward an unverified shaft wall.
      const {ex,t}=this, aim=center(edge), revision=ex.corrections, end=ex.now()+1200;
      const blocked=(a,b)=>ex.entities().blocksSweep(a,b);
      for (;;) {
        ex.guard();
        const p=this.feet;
        if (revision!==ex.corrections || ex.now()>=end || horizontal(p,aim)>.22 ||
            p.y<edge.y-STOP_Y || !shaftExit(t,from,blocked,edge.outlet)) return false;
        if (Math.abs(p.y-edge.y)<STOP_Y && this.entity.onGround!==false) return true;
        await ex.tick();
      }
    }
    if (!emergency && edge.motion==='jump' && from.medium!=='water' && !this.t.at(from).isWaterVolume &&
        edge.y-from.y>.6 && (edge.x!==from.x || edge.z!==from.z))
      return !await this.stepJump(from,edge);
    const {ex,bot,t}=this, end=ex.now()+4500, aim=edge.aim ?? center(edge), stopXz=edge.stopXz ?? STOP_XZ;
    const cellEdge={x:Math.floor(edge.x),y:edge.y,z:Math.floor(edge.z)};
    const aquatic=wetMotion(edge.motion), escape=edge.motion==='escape', climb=edge.motion==='climb';
    const shallow=aquatic?t.surfaceAt(cellEdge):null, supported=shallow!==null;
    const descend=edge.motion==='swim_down'||edge.motion==='dive';
    const asGround=(!aquatic && !climb) || supported;
    ex.watch.pause(); const revision=ex.corrections;
    let swimPump=false;
    for (;;) {
      ex.guard();
      if (revision!==ex.corrections) return false;
      const p=this.feet, vel=this.entity.velocity??{x:0,y:0,z:0};
      if (!escape && !emergency && this.hazard()) return false;
      const d=Math.hypot(aim.x-p.x,aim.z-p.z), st=this.stance();
      const atHeight=asGround ? Math.abs((shallow??edge.y)-p.y)<STOP_Y && this.entity.onGround!==false :
        climb && edge.y<from.y
          ? p.y<=edge.y+(t.surfaceAt(cellEdge)===edge.y?STOP_Y:.25) &&
            (t.surfaceAt(cellEdge)!==edge.y || this.entity.onGround!==false)
          : (st?.y===Math.floor(edge.y) || !descend && p.y>=edge.y && p.y<edge.y+1);
      if (ex.now()>=end || ex.occupied(cellEdge,from) || !t.hasBodyClearance(cellEdge,edge.y) ||
        (aquatic ? !t.at(cellEdge).isWaterVolume : (!climb || !t.at(cellEdge).isClimbable) && t.surfaceAt(cellEdge)!==edge.y)) return false;
      const glide=edge.ice ? Math.hypot(vel.x,vel.z) : 0;
      if(d<stopXz && atHeight && st && glide<.025) {
        if (descend || climb) ex.control('sneak',false);
        return true;
      }
      const dx=aim.x-p.x, dz=aim.z-p.z, along=d>0?(dx*vel.x+dz*vel.z)/d:0;
      const coast=edge.ice ? Math.max(0,along)*10 : 0;
      let horizontal=edge.motion!=='settle' && (edge.ice ?
        d>stopXz*.45 && (d>coast+.025 || glide<.016) :
        d>Math.min(aquatic?.10:.12,stopXz*.6) &&
        (aquatic || escape || climb || edge.motion==='jump' || d>Math.max(0,along)*1.5+.02 || Math.hypot(vel.x,vel.z)<.018));
      if (edge.ice && edge.motion==='walk' && from.y===edge.y) {
        const foot={...p,y:edge.y}, brake=offset(foot,vel.x*10,0,vel.z*10);
        const towards=offset(foot,(aim.x-p.x)*.35/Math.max(d,.35),0,(aim.z-p.z)*.35/Math.max(d,.35));
        if (!groundCorridor(t,foot,brake,{allowIce:true}) ||
            !groundCorridor(t,foot,towards,{allowIce:true})) horizontal=false;
      }
      const sw=computeSwimControls(t,p,vel,aim,edge,from.y,{
        width:this.entity.width??.6,
        height:this.entity.height??1.8,
        eyeHeight:this.entity.eyeHeight??1.62,
        onGround:this.entity.onGround===true,
        isInWater:this.entity.isInWater,
        shallow,
        swimPump,
        d,
        horizontal,
        aquatic,
      });
      swimPump=sw.swimPump;
      const climbOutOfWater=!aquatic && !descend && !climb && this.entity.onGround===false &&
        (from.medium==='water' || this.entity.isInWater || t.at(p).isWaterVolume) &&
        p.y<edge.y+.05 && sw.ceilingClear;
      const jump=!descend && (sw.rising || climbOutOfWater || climb && edge.y>p.y ||
        edge.motion==='jump' && p.y<edge.y-.1 || escape && (this.hazard()==='lava'||p.y<edge.y-.08));
      const sneak=climb && edge.y<p.y && (t.at(cellEdge).name==='scaffolding' || t.at(cell(p)).name==='scaffolding');
      const moving=horizontal||jump||descend||aquatic&&supported&&!atHeight||edge.motion==='drop'||climb&&edge.y<p.y;
      const waypoint=aquatic?{...aim,y:shallow??edge.y+(descend?.2:.15)}:aim;
      if(ex.watch.sample(p,moving,waypoint)) return false;
      if(horizontal) await ex.steer(new Vec3(aim.x-sw.leadX,sw.lookY,aim.z-sw.leadZ));
      if(revision!==ex.corrections) return false;
      ex.control('forward',horizontal);ex.control('jump',jump);
      if (climb) ex.control('sneak',sneak);
      else if (aquatic) ex.control('sneak',sw.sink);
      if(!jump && bot.jumpQueued) bot.jumpQueued=false;
      await ex.tick();
    }
  }

  canSprint() {
    const e=this.entity, bot=this.bot;
    return this.ex.spec.allowSprint && bot.food>6 && !bot.usingHeldItem && !this.source?.session?.shieldRaised &&
      !bot.getControlState?.('sneak') && !e.isInWater && !e.isInLava && !e.isInWeb && !e.elytraFlying;
  }

  async stepJump(from,to,{stop=true,runout=false}={}) {
    const {ex,bot,t}=this, {signal}=ex.ctx, revision=ex.corrections, aim=center(to);
    const pose=standing, origin=center(from);
    let interrupted=null;
    const interrupt=reason=>{interrupted=reason;ex.clear();};
    const abort=()=>interrupt('interrupted');
    const check=()=>{
      ex.guard();
      return interrupted || (signal?.aborted?'interrupted':revision!==ex.corrections?'correction':this.hazard()?'hazard_transition':null);
    };
    const dx=aim.x-origin.x, dz=aim.z-origin.z, len=Math.hypot(dx,dz)||1, ux=dx/len, uz=dz/len;
    const half=pose.width/2+.015;
    const bounds=[
      Math.floor(Math.min(origin.x,aim.x)-half),
      Math.floor(Math.min(from.y,to.y))-1,
      Math.floor(Math.min(origin.z,aim.z)-half),
      Math.floor(Math.max(origin.x,aim.x)+half),
      Math.floor(Math.max(from.y,to.y)+1.252+pose.height),
      Math.floor(Math.max(origin.z,aim.z)+half),
    ];
    let startSeq=ex.changeSeq;
    const checkEntities=()=>{
      if (ex.entities().blocksSweep(this.feet,aim,pose.width,pose.height)) interrupt('blocked_entity');
    };
    const checkGeometry=()=>Boolean(jumpCorridor(t.cached(),from,to,pose));
    const checkHeadroom=()=>sweptBodyClear(t.cached(),{...origin,y:from.y+1.252},{...aim,y:from.y+1.252},pose);
    signal?.addEventListener('abort',abort,{once:true});
    const end=ex.now()+2500;
    let failed=false, headroomClear=false, jamTicks=0;
    try {
      const initialProof=jumpCorridor(t.cached(),from,to,{...pose,blocked:(a,b)=>ex.entities().blocksSweep(a,b,pose.width,pose.height)});
      if (!initialProof) { failed=true; return ex.entities().occupies(to,from)?'blocked_entity':'changed'; }
      headroomClear=checkHeadroom();
      ex.activeCorridor={bounds,hit:0,interrupt,checkEntities,checkGeometry};
      const initAlong=(this.feet.x-aim.x)*ux+(this.feet.z-aim.z)*uz;
      const initLook=(stop && this.feet.y>=to.y-.05 && initAlong>.02)?{x:this.feet.x+ux,z:this.feet.z+uz}:aim;
      await ex.steer(new Vec3(initLook.x,this.eye().y,initLook.z));
      let issue=check();
      if (issue) { failed=true; return issue; }
      for (;;) {
        if ((issue=check())) { failed=true; return issue; }
        if (ex.corridorChanged(startSeq,bounds)) {
          if (!jumpCorridor(t.cached(),from,to,pose)) { failed=true; return 'changed'; }
          headroomClear=checkHeadroom();
          startSeq=ex.changeSeq;
        }
        const p=this.feet, v=this.entity.velocity??{x:0,y:0,z:0};
        const grounded=this.entity.onGround!==false, st=this.stance();
        if (ex.entities().blocksSweep(p,aim,pose.width,pose.height)) { failed=true; return 'blocked_entity'; }
        if (p.y<Math.min(from.y,to.y)-.5 || ex.now()>=end) { failed=true; return 'changed'; }
        const stepBoundary=horizontal(origin,aim)*.5;
        const along=(p.x-aim.x)*ux+(p.z-aim.z)*uz, velAlong=v.x*ux+v.z*uz;
        const lateral=Math.abs((p.x-aim.x)*(-uz)+(p.z-aim.z)*ux);
        const alignedOnTarget=st && key(st)===key(to) && (!st.recenter || (!stop && lateral<=.35 && -along<=stepBoundary+.08));
        const onTarget=alignedOnTarget && Math.abs(p.y-to.y)<STOP_Y && grounded;
        const d=horizontal(aim,p), speed=Math.hypot(v.x,v.z);
        if (onTarget && (!stop || (d<STOP_XZ && speed<.045))) {
          ex.control('jump',false);
          if (bot.jumpQueued) bot.jumpQueued=false;
          return null;
        }
        if (ex.watch.sample(p,true,aim)) { failed=true; return 'stuck'; }
        if (grounded && this.entity.isCollidedHorizontally && velAlong<.02 && p.y<to.y-.05) {
          if (++jamTicks>=6) { failed=true; return 'stuck'; }
        } else jamTicks=0;
        const openClimb=!stop && headroomClear;
        const takeoffReach=stepBoundary+1.25;
        const leadTicks=grounded?2.6:(v.y>.30?2.1:1.1);
        const wallMargin=stepBoundary+(grounded?.39:.315);
        const nextClear=-along-Math.max(0,velAlong)*leadTicks>wallMargin;
        const sprintClear=-along-Math.max(velAlong,.28)*leadTicks>wallMargin;
        if (!onTarget) {
          const bleedSprint=grounded && velAlong>.17 && -along>stepBoundary+.85;
          const shouldJump=grounded && p.y<to.y-.05 && !bot.jumpQueued && !bot.jumpTicks && !bleedSprint && -along<=takeoffReach;
          const stairCoast=p.y<to.y-.05 && ((!nextClear && velAlong>.075) || bleedSprint);
          const sneak=p.y<to.y-.05 && (!nextClear || bleedSprint);
          const forward=!stop ? !stairCoast : (p.y<to.y-.05 || along<=.02);
          const back=stop && p.y>=to.y-.05 && along>.08 && velAlong>-.05;
          const sprint=openClimb && runout && this.canSprint() && forward && !sneak && (p.y>=to.y-.05 || (sprintClear && !shouldJump));
          const lookPt=((!stop && along>-.1) || (stop && p.y>=to.y-.05 && (back || (along>.02 && !forward))))
            ? {x:p.x+ux,z:p.z+uz} : aim;
          await ex.steer(new Vec3(lookPt.x,this.eye().y,lookPt.z));
          if ((issue=check())) { failed=true; return issue; }
          ex.control('sneak',sneak);ex.control('sprint',sprint);
          ex.control('back',back);ex.control('forward',forward);ex.control('jump',shouldJump);
          if (!shouldJump && bot.jumpQueued) bot.jumpQueued=false;
        } else {
          const coast=Math.max(0,((aim.x-p.x)*v.x+(aim.z-p.z)*v.z)/Math.max(d,.001))*2.25;
          const forward=d>.06 && (d>coast+.03 || speed<.015);
          const back=!forward && along>.08 && velAlong>-.03;
          if (forward) await ex.steer(new Vec3(aim.x,this.eye().y,aim.z));
          else if (back) await ex.steer(new Vec3(p.x+ux,this.eye().y,p.z+uz));
          if ((issue=check())) { failed=true; return issue; }
          ex.control('jump',false);
          if (bot.jumpQueued) bot.jumpQueued=false;
          ex.control('sneak',true);ex.control('sprint',false);
          ex.control('back',back);ex.control('forward',forward);
        }
        await ex.tick();
      }
    } finally {
      ex.activeCorridor=null;
      signal?.removeEventListener('abort',abort);
      if (failed) ex.clear();
    }
  }

  // Align once. All subsequent movement, including braking, is certified and
  // issued one observed physics tick at a time. No ordinary edge recovery is
  // safe at a missed takeoff.
  async crossParkour(macro) {
    const {ex,bot,t}=this, {from,takeoff,landing,bounds}=macro, {signal}=ex.ctx;
    const revision=ex.corrections, startSeq=ex.changeSeq;
    let clock=null;
    const dx=landing.x-takeoff.x,dz=landing.z-takeoff.z,len=Math.hypot(dx,dz), ux=dx/len,uz=dz/len;
    const origin=center(from), lip=center(takeoff);
    const proof={bot,terrain:t,macro,entities:ex.entities(),verifier:ex.host.verifier,memory:ex.host.memory};
    let interrupted=null, playback=null, cursor=0;
    const interrupt=why=>{interrupted=why;ex.clear();};
    const abort=()=>interrupt('interrupted');
    const occupied=()=>{
      const index=ex.entities();
      if (!index.entries.size) return false;
      if (index.blocksParkour(macro)) return true;
      let last=this.feet;
      for (let i=cursor;playback && i<playback.frames.length;i++) {
        const p=playback.frames[i].position;
        if (index.blocksSweep(last,p,this.entity.width??.6,this.entity.height??1.8)) return true;
        last=p;
      }
      return false;
    };
    const checkEntities=()=>{if (occupied()) interrupt('blocked_entity');};
    const check=()=>{
      ex.guard();
      if (interrupted || signal?.aborted) return interrupted??'interrupted';
      if (revision!==ex.corrections) return 'correction';
      if (ex.corridorChanged(startSeq,bounds)) return 'changed';
      if (occupied()) return 'blocked_entity';
      return null;
    };
    const replay=async (flight,bank=false)=>{
      const half=(this.entity.width??.6)/2+.015, height=this.entity.height??1.8;
      // The candidate's certified world footprint is fixed. Reject boosted
      // or off-axis arcs escaping it instead of replaying unchecked frames.
      if (flight.frames.some(({position:p})=>p.y>takeoff.y+1.253 ||
          Math.floor(p.x-half)<bounds[0] || Math.floor(p.x+half)>bounds[3] ||
          Math.floor(p.z-half)<bounds[2] || Math.floor(p.z+half)>bounds[5] ||
          Math.floor(p.y)-1<bounds[1] || Math.floor(p.y+height)>bounds[4])) return 'changed';
      const launchTick=ex.tickSeq;
      playback=flight;
      try {
        // Launch, airborne and settle controls share one tick-indexed proof.
        // Short bank pacing frames have no launch and must remain grounded.
        for (cursor=0;cursor<flight.frames.length;cursor++) {
          const frame=flight.frames[cursor], issue=check();
          if (issue) return issue;
          const airborne=!bank && flight.landingTick!=null && cursor<=flight.landingTick;
          if ((airborne && ex.tickSeq!==launchTick+cursor) || (!cursor || bank && frame.controls.sprint) && !this.canSprint())
            return 'changed';
          if (!await ex.parkourFrame(frame.controls) && (airborne || cursor===0)) return 'changed';
          const changed=check();
          if (changed) return changed;
          if (distance(this.feet,frame.position)>(airborne?.10:.18) ||
              (airborne && this.entity.onGround!==frame.onGround) ||
              (frame.velocity && distance(this.entity.velocity,frame.velocity)>(airborne?.06:.12)) ||
              this.entity.isInWater || this.entity.isInLava ||
              (airborne && this.entity.isCollidedHorizontally) ||
              this.entity.isCollidedVertically && !this.entity.onGround) return 'changed';
        }
        return null;
      } finally {playback=null;cursor=0;}
    };
    signal?.addEventListener('abort',abort,{once:true});
    try {
      clock=ex.trackParkourTicks();
      const blocked=check();
      if (blocked) return blocked;
      let verifySeq=ex.changeSeq;
      if (!this.canSprint() || !verifyParkour(t,macro,ex.spec)) return 'changed';
      // align_runup: a planner label has no trusted momentum or sub-cell
      // position. Recenter a skewed approach on the certified starting bank.
      const lateral=(this.feet.x-origin.x)*uz-(this.feet.z-origin.z)*ux;
      if (Math.abs(lateral)>.1) {
        const align=await this.followGround([from],from,{direct:true});
        if (!align.reached) return align.reason;
      }
      ex.activeCorridor={bounds,hit:0,interrupt,checkEntities};
      await ex.steer(new Vec3(this.feet.x+ux,this.eye().y,this.feet.z+uz));
      let flight, issue, hopped=false, paced=false;
      // A freshly spawned adapter can report onGround before its first gravity
      // update. Observe the resting stance without accelerating toward the lip.
      if (this.entity.velocity.y===0 && Math.hypot(this.entity.velocity.x,this.entity.velocity.z)<.005) {
        for (let k=0;k<2;k++) {
          if ((issue=check())) return issue;
          if (!await ex.parkourFrame({})) return 'changed';
          if (this.entity.onGround && this.entity.velocity.y!==0) break;
        }
      }
      // accelerate -> takeoff. Forecast from THIS velocity, not a nominal
      // speed at the A* stance. If the next tick cannot brake on the bank,
      // the opportunity is already lost.
      for (let run=0;run<36;run++) {
        if ((issue=check())) return issue;
        const p=this.feet, st=this.stance(), projected=(p.x-lip.x)*ux+(p.z-lip.z)*uz;
        if (!this.canSprint() || !st || !macro.runUpCells.some(c=>key(c)===key(st)) ||
            Math.abs((p.x-lip.x)*uz-(p.z-lip.z)*ux)>.2 || projected>.72) return 'changed';
        if (macro.kind==='vault' && !hopped && projected>=-6 && projected<=-2) {
          const hop=forecastRunUpHop(proof);
          if (hop) {
            if ((issue=await replay(hop))) return issue;
            hopped=true;continue;
          }
        }
        if (projected>=-2) {
          flight=forecastParkour(proof);
          if (flight) break;
        }
        const accelerate={forward:true,sprint:true};
        if (!forecastBankStep(proof,accelerate)) {
          const approach=!paced && forecastBankApproach(proof);
          if (!approach) return 'changed';
          if ((issue=await replay(approach,true))) return issue;
          paced=true;continue;
        }
        if (!await ex.parkourFrame(accelerate)) return 'changed';
      }
      if (!flight || (ex.changeSeq!==verifySeq && ex.corridorChanged(verifySeq,bounds) && !verifyParkour(t,macro,ex.spec))) return 'changed';
      if ((issue=await replay(flight))) return issue;
      for (let s=0;s<2;s++) {
        const stNow=this.stance(), spd=Math.hypot(this.entity.velocity.x,this.entity.velocity.z);
        if (stNow && key(stNow)===key(landing) && spd<.045) return null;
        if (!stNow || key(stNow)!==key(landing)) break;
        if ((issue=check())) return issue;
        await ex.parkourFrame({sneak:true});
      }
      return key(this.stance()??{})===key(landing) && Math.hypot(this.entity.velocity.x,this.entity.velocity.z)<.045 ? null:'changed';
    } finally {
      ex.activeCorridor=null;clock?.();signal?.removeEventListener('abort',abort);ex.clear();
    }
  }

  // Test the actual installed physics on a copy. A candidate must return to
  // ordinary ground with enough certified run-out; this is not a gap jump.
  sprintJump(aim,floor,pose) {
    const {bot,t,ex}=this, p=this.feet;
    if (!ex.spec.allowSprintJump || !bot.version || !bot.physics?.simulatePlayer || !bot.inventory?.slots || !p.clone ||
        !this.entity.velocity?.clone || !this.entity.effects ||
        !this.entity.onGround || bot.jumpTicks>0 || bot.jumpQueued || horizontal(p,aim)<4.5) return false;
    const control={forward:true,back:false,left:false,right:false,sneak:false,sprint:true,jump:true};
    const state=new PlayerState(bot,control);
    // PlayerState aliases attributes. The installed simulator rewrites the
    // sprint modifier, so a forecast must isolate that record as well as XYZ.
    const speedKey=bot.physics.movementSpeedAttribute, speed=state.attributes?.[speedKey];
    if (speed) state.attributes={...state.attributes,[speedKey]:{...speed,modifiers:(speed.modifiers??[]).map(m=>({...m}))}};
    state.yaw=angle(p,aim);
    const getBlock=pos=>bot.blockAt(pos,false);
    for (let i=0;i<16;i++) {
      const before=state.pos.clone();
      bot.physics.simulatePlayer(state,{getBlock});
      control.jump=false;
      const after=state.pos;
      if (state.isInWater || state.isInLava || state.isCollidedHorizontally ||
          (state.isCollidedVertically && !state.onGround) || after.y<floor-.001 ||
          ex.entities().blocksSweep(before,after,pose.width,pose.height)) return false;
      if (i>0 && state.onGround) {
        const stop=offset(after,state.vel.x*3,0,state.vel.z*3);
        const forward=(aim.x-after.x)*(aim.x-p.x)+(aim.z-after.z)*(aim.z-p.z);
        return after.y===floor && forward>1 &&
          groundCorridor(t,after,stop,pose) && groundCorridor(t,after,aim,pose);
      }
    }
    return false;
  }

  groundSegment(edges,i,start,level,pose) {
    const {t,ex}=this, view=t.cached(), seq=ex.changeSeq, edge=edges[i];
    if (edge.y!==start.y) {
      const dy=edge.y-start.y, jump=dy>.6 && jumpCorridor(view,start,edge,pose);
      if (dy>.6?!jump:!elevationCorridor(view,start,edge,pose,ex.spec.maxDropDown)) return {reason:'changed'};
      const crest=jump?jump.crest:Math.max(start.y,edge.y);
      // A low tunnel may be walkable after landing but not while falling through its entrance.
      const runoutPose={...pose,height:pose.height+crest-edge.y};
      let j=i, shortLanding=false;
      while (j+1<edges.length && j<i+3 && edges[j+1].y===edge.y &&
          edges[j+1].x-edges[j].x===edge.x-start.x && edges[j+1].z-edges[j].z===edge.z-start.z) {
        if (!groundCorridor(view,aimAt(edge),aimAt(edges[j+1]),runoutPose)) {shortLanding=true;break;}
        j++;
      }
      return {elevated:true,motion:edge.motion??groundMotion(edge.y-start.y),j,aim:aimAt(edges[j]),
        heading:angle(aimAt(start),aimAt(edge)),runoutPose,shortLanding,seq};
    }
    let segment;
    for (let j=i;j<Math.min(edges.length,i+8);j++) {
      const aim=aimAt(edges[j]);
      if (edges[j].y!==start.y || j>i && !smooth(j===i+1?start:edges[j-2],edges[j-1],edges[j]) ||
          horizontal(level,aim)>6 || !groundCorridor(view,level,aim,pose)) break;
      if (ex.entities().blocksSweep(level,aim,pose.width,pose.height)) return segment??{reason:'blocked_entity'};
      segment={aim,j,heading:angle(level,aim),seq};
    }
    return segment??{reason:'changed'};
  }

  // A segment is either a certified single-plane shortcut, or one change of
  // elevation with straight, dry landing room. Both use the same input lease.
  async followGround(edges,from,{direct=false,takeContinuation,arrived}={}) {
    const {ex,t}=this, revision=ex.corrections, {signal}=ex.ctx;
    const pose={width:this.entity.width??.6,height:this.entity.height??1.8};
    const origin=k=>k?edges[k-1]:from;
    const clearEdge=(a,b,view=t)=>a.y===b.y ? groundCorridor(view,aimAt(a),aimAt(b),pose) :
      elevationCorridor(view,a,b,pose,ex.spec.maxDropDown);
    const abort=()=>ex.clear();
    let i=0, segment, airborne=false, lastJump=-Infinity, tailCommitted=false, jamTicks=0, jamStart=null;
    let end=ex.now()+Math.max(4500,edges.length*700);
    const fail=reason=>({reason,index:i});
    ex.watch.pause();
    signal?.addEventListener('abort',abort,{once:true});
    try {
      while (i<edges.length) {
        if (signal?.aborted) return fail('interrupted');
        ex.guard();
        if (revision!==ex.corrections) return fail('correction');
        if (this.hazard()) return fail('hazard_transition');
        const p=this.feet, v=this.entity.velocity??{x:0,y:0,z:0}, speed=Math.hypot(v.x,v.z);
        if (direct && arrived && this.entity.onGround!==false) {
          const curSt=this.stance();
          if (curSt && arrived(curSt)) return {reached:true};
        }
        const brake=offset(p,v.x*2.5,0,v.z*2.5);
        const tail=edges.at(-1);
        if (takeContinuation && !tailCommitted) {
          const prevOrigin=origin(edges.length-1);
          const more=takeContinuation(tail,next=>{
            const turn=Math.abs(between(angle(aimAt(prevOrigin),aimAt(tail)),angle(aimAt(tail),aimAt(next))));
            const gentle=turn<=1.15 && (turn<=.9 || (prevOrigin.y===tail.y && tail.y===next.y &&
              groundCorridor(t,aimAt(prevOrigin),aimAt(next),pose)));
            return gentle && clearEdge(tail,next) && !ex.occupied(next,tail);
          });
          if (more?.length) {
            if (segment?.elevated && segment.j===edges.length-1) segment=null;
            edges.push(...more);end+=more.length*700;
          }
        }
        const start=origin(i), edge=edges[i], floor=start.y;
        const level={x:p.x,y:floor,z:p.z};
        if (airborne && this.entity.onGround) airborne=false;
        if (segment && ex.changeSeq!==segment.seq) {
          if (ex.corridorChanged(segment.seq,ex.activeCorridor.bounds)) {
            const clear=segment.elevated ? clearEdge(start,edge) && (segment.j===i ||
              groundCorridor(t,aimAt(edge),segment.aim,segment.runoutPose)) : groundCorridor(t,level,segment.aim,pose);
            if (!clear) return fail('changed');
          }
          segment.seq=ex.changeSeq;
        }
        if (!segment) {
          segment=this.groundSegment(edges,i,start,level,pose);
          if (segment.reason) return fail(segment.reason);
        }
        const {aim,j,elevated}=segment, d=horizontal(p,aim), terminal=j===edges.length-1;
        const next=edges[j+1], after=edges[j+2], corner=edges[j], nextAim=next && aimAt(next);
        const bend=next ? Math.abs(between(segment.heading,angle(aim,nextAim))) : 0;
        const bend2=next && after && after.y===next.y ? Math.abs(between(angle(aim,nextAim),angle(nextAim,aimAt(after)))) : 0;
        const turnAngle=Math.max(bend,bend2*.65);
        const baseRef=elevated?aimAt(edge):level;
        const nextClear=next ? (next.y!==corner.y ? clearEdge(corner,next) :
          groundCorridor(t,baseRef,nextAim,pose) && !ex.entities().blocksSweep(baseRef,nextAim,pose.width,pose.height)) : false;
        let cornerClear=false;
        if (next) {
          if (next.y===corner.y) {
            if (segment.cornerSeq!==ex.changeSeq) {
              segment.cornerSeq=ex.changeSeq;
              segment.cornerGeomClear=groundCorridor(t,aim,nextAim,pose);
              segment.tightHeadroom=t.obstacles(t.bodyBoxAt(offset(aim,0,.4,0),pose.width,pose.height)).length>0;
            }
            cornerClear=segment.cornerGeomClear && !ex.entities().blocksSweep(aim,nextAim,pose.width,pose.height);
          } else {
            cornerClear=clearEdge(corner,next);
          }
        }
        const sharpTurn=next && (segment.shortLanding || corner.stopXz!=null || ex.occupied(next,corner) ||
          !cornerClear || bend>1.75 || (next.y<corner.y-1.25 && bend>.85));
        const stop=terminal || sharpTurn, stopXz=corner.stopXz??STOP_XZ;
        const along=((aim.x-p.x)*v.x+(aim.z-p.z)*v.z)/Math.max(d,.001);
        const coast=Math.max(0,along)*2.25, grounded=this.entity.onGround!==false;
        const st=this.stance(), inCell=st && key(st)===key(corner);
        let forward,sprint,launch=false,back=false,sneak=false,steerAim=aim;
        if (elevated) {
          if (segment.motion==='jump') {
            const crestDropTurn=j===i && next && next.y<corner.y-.6 && bend>.85;
            const reason=await this.stepJump(start,edge,{stop:(stop || crestDropTurn) && j===i,runout:j>i});
            if (reason) return fail(reason);
            i++;segment=null;jamTicks=0;jamStart=null;continue;
          }
          const landing=aimAt(edge), dy=edge.y-floor;
          const landed=grounded && Math.abs(p.y-edge.y)<.025;
          const delta=between(angle(p,aim),this.entity.yaw??0);
          const descendingStairs=!stop && j===i && dy<0 && bend<.1 && next.y<edge.y;
          // Contact with a descending tread can be under the back of the foot:
          // the centre is already over the next (lower) cell. Height alone is
          // insufficient; the footprint must still overlap the verified tread.
          if (landed && descendingStairs && (p.x-landing.x)*(edge.x-start.x)+(p.z-landing.z)*(edge.z-start.z)>=0 &&
              footprintSupports(t,p,pose).some(s=>key(s.stand)===key(edge))) { i++;segment=null;jamTicks=0;jamStart=null;continue; }
          if (landed && st) {
            // A falling body may touch down a cell into its verified run-out.
            let k=i;
            while (k<j && key(edges[k])!==key(st)) k++;
            // A step-up can lift the feet while their trailing half is still
            // over the lower slab. Hand back to the plane only on full support.
            if (k<j && groundCorridor(t,p,aim,pose) || inCell && !stop && (d<.48 || next.y>edge.y)) {
              i=k+1;segment=null;jamTicks=0;jamStart=null;continue;
            }
            if (inCell && d<stopXz && (!stop || !st.recenter && speed<.045)) { i=j+1;segment=null;jamTicks=0;jamStart=null;continue; }
          }
          if (p.y<Math.min(edge.y,floor)-STOP_Y || p.y>Math.max(edge.y,floor)+STOP_Y ||
              t.surfaceAt(edge)!==edge.y) return fail('changed');
          const entities=ex.entities();
          if (entities.blocksSweep(p,aim,pose.width,pose.height) ||
              entities.blocksSweep(landing,aim,pose.width,segment.runoutPose.height)) return fail('blocked_entity');
          // Limit drift on a short terminal landing. Air friction alone takes
          // much longer than ground friction to arrest a three-block descent.
          const room=stop?d:Infinity;
          const fallTicks=dy<0 && !landed ? Math.ceil(Math.sqrt(Math.max(0,p.y-edge.y)*25))+2 : 0;
          back=!grounded && fallTicks>0 && along*fallTicks>room+.06 && Math.abs(delta)<.6;
          const settleRadius=stop?Math.min(stopXz*.85,Math.max(.035,stopXz*.65)):Math.min(.035,stopXz*.55);
          forward=!stop || ((d>settleRadius || !inCell) &&
            (d>Math.max(coast,along*fallTicks)+.04 || speed<.018));
          if (terminal && (back || (inCell && d<=stopXz && speed<.045))) tailCommitted=true;
          sprint=!direct && this.canSprint() && forward && Math.abs(delta)<.35 && (!stop || d>2);
          // On descending stairs steer through the landing, not back at its
          // centre when the falling body's footprint has already crossed it.
          if (!stop && j===i && dy<-.6 && bend<.1 && next.y!==edge.y) {
            const exit=descendingStairs ? .35 : .14;
            steerAim=offset(aim,(edge.x-start.x)*exit,0,(edge.z-start.z)*exit);
            sprint=false;
            const limit=(descendingStairs ? .55 : .34)/Math.max(1,fallTicks);
            if (grounded && !landed) forward=speed<Math.max(.09,limit);
            if (!descendingStairs && !grounded && fallTicks>0) {
              const remaining=(aim.x-p.x)*(edge.x-start.x)+(aim.z-p.z)*(edge.z-start.z);
              // Leave room for the next takeoff instead of running into its
              // face. Gravity must bring us to this tread before another jump.
              back=speed*fallTicks>remaining+.05 && speed>.03;
              forward=!back;sneak=true;
            } else sneak=!grounded && speed>limit;
          }
        } else {
          if (Math.abs(p.y-floor)>STOP_Y && !airborne) return fail('changed');
          const nextRise=!stop && bend<.1 && next.y>floor+.6;
          const nextDrop=!stop && bend<.1 && next.y<floor-.6;
          const tightCorner=!stop && next && turnAngle>1.1 && !nextClear;
          const radius=stop ? stopXz : nextRise ? .95 : nextDrop ? .36 : (nextClear ? (next.y>floor+.6 && bend>.45 ? .26 : bend<=1.0 ? .45 : .35) : .29);
          const clearTransition=stop ? (!st?.recenter && inCell && speed<.045) :
            (nextRise || nextDrop || nextClear || !bend || groundCorridor(t,p,nextAim,pose) || (inCell && d<.22 && (!tightCorner || speed<=.10)));
          if (!airborne && d<radius && st && clearTransition) {
            i=j+1;segment=null;jamTicks=0;jamStart=null;continue;
          }
          const ahead=d>1.6?offset(level,(aim.x-p.x)*1.6/d,0,(aim.z-p.z)*1.6/d):aim;
          if (!groundCorridor(t,level,ahead,pose)) return fail('changed');
          if (ex.entities().blocksSweep(level,ahead,pose.width,pose.height)) return fail('blocked_entity');
          if (airborne && !sweptBodyClear(t,p,offset(p,v.x,Math.max(floor-p.y,v.y),v.z),{...pose,dry:true}))
            return fail('changed');
          let speedCap=Infinity;
          if (!stop && next) {
            if (turnAngle>1.1) speedCap=!nextClear && d<1.25 ? .085 : d<1.0 ? (next.y!==floor?.16:.205) : Infinity;
            else if (turnAngle>.45) {
              const tightHeadroom=next.y===corner.y && segment.cornerSeq===ex.changeSeq
                ? segment.tightHeadroom
                : t.obstacles(t.bodyBoxAt(offset(aim,0,.4,0),pose.width,pose.height)).length>0;
              if ((!nextClear || tightHeadroom || next.y!==floor) && d<1.0) speedCap=tightHeadroom?.19:next.y!==floor?.19:.205;
            }
            if (next.y===floor && bend>.15 && nextClear && d<.95) {
              const blend=Math.min(.65,Math.max(0,(.95-d)/.7));
              const cand={x:aim.x+(nextAim.x-aim.x)*blend,y:aim.y,z:aim.z+(nextAim.z-aim.z)*blend};
              if (groundCorridor(t,level,cand,pose) && !ex.entities().blocksSweep(level,cand,pose.width,pose.height))
                steerAim=cand;
            }
          }
          const delta=between(angle(p,steerAim),this.entity.yaw??0);
          const settleRadius=stop?Math.min(stopXz*.85,Math.max(.035,stopXz*.65)):Math.min(.035,stopXz*.55);
          forward=airborne || ((!inCell || d>settleRadius) &&
            (!stop || d>coast+.04 || speed<.018) && (Math.abs(delta)<.95 || speed<.08));
          const brakeUnsafe=!groundCorridor(t,level,{...brake,y:floor},pose) &&
            !(next && !stop && (next.y!==floor || nextClear) && d<.85);
          if (brakeUnsafe) {
            if (airborne) return fail('changed');
            forward=false;
          }
          if (!stop && speed>speedCap && d<1.1) forward=false;
          if (terminal && inCell && d<=stopXz && speed<.045) tailCommitted=true;
          sprint=!direct && this.canSprint() && forward && (!stop || d>Math.max(1.25,coast+1)) &&
            Math.abs(delta)<.35 && speedCap>.22 && (!next || turnAngle<=1.1 || d>1.35);
          launch=!airborne && sprint && speed>.09 && ex.now()-lastJump>=500 && this.sprintJump(aim,floor,pose);
          if (launch) { airborne=true;lastJump=ex.now(); }
          sprint ||= airborne && this.canSprint();
        }
        if (forward && !launch && grounded && this.entity.isCollidedHorizontally && speed<.025) {
          if (!jamTicks) jamStart={...p};
          jamTicks++;
          if (jamTicks>=6 && distance(p,jamStart)<.05) {
            return fail('stuck');
          }
        } else { jamTicks=0; jamStart=null; }
        if (ex.now()>=end || ex.watch.sample(p,forward || back || launch || !grounded,aim)) return fail('stuck');
        const crest=airborne?floor+1.252:floor;
        const bounds=corridorBounds(level,aim,brake,pose.height,pose.width,crest);
        ex.activeCorridor={bounds,hit:0};
        const seq=ex.changeSeq;
        if ((forward || back) && (!airborne || elevated)) await ex.steer(new Vec3(steerAim.x,this.eye().y,steerAim.z));
        if (signal?.aborted) return fail('interrupted');
        ex.guard();
        if (revision!==ex.corrections) return fail('correction');
        if (seq!==ex.changeSeq && ex.corridorChanged(seq,bounds)) continue;
        ex.control('sneak',sneak);ex.control('sprint',sprint);ex.control('back',back);
        ex.control('forward',forward);ex.control('jump',launch);
        if (!launch && this.bot.jumpQueued) this.bot.jumpQueued=false;
        await ex.tick();
      }
      return {reached:true};
    } finally {
      ex.activeCorridor=null;
      signal?.removeEventListener('abort',abort);
      ex.clear();
    }
  }
}
