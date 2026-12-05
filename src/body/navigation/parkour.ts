import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';
import { cell, key, offset } from './terrain.js';
import { crossesBox, groundCorridor, sweptBodyClear } from './corridor.js';

const require=createRequire(import.meta.url);
const {PlayerState}=createRequire(require.resolve('mineflayer/package.json'))('prismarine-physics');
const dirs=[[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
const point=({x,y,z}: any)=>({x,y,z});
const center=(p: any)=>offset(p,.5,0,.5);
const same=(a: any,b: any)=>a.x===b.x && a.y===b.y && a.z===b.z;
const top=(b: any)=>b.loaded && !b.fenced && b.isSolidFloor && !b.isWater && !b.isIce && !b.isHazard && !b.isFalling && b.name!=='slime_block';
const forbidden=(b: any)=>!b.loaded || b.fenced || b.isHazard || b.isPointedDripstone || b.maxY>1 || b.isIce;
const clear=(b: any)=>!forbidden(b) && !b.isWater && !b.isClimbable && !b.isWoodenDoorLike && !b.shapes.length;

function bankAt(t: any,x: any,refY: any,z: any,maxDelta=.15) {
  const base=Math.floor(refY);
  const hasAtXYZ=typeof t.atXYZ==='function';
  const hasSurfaceXYZ=typeof t.surfaceAtXYZ==='function';
  const hasClearXYZ=typeof t.hasBodyClearanceXYZ==='function';
  const fx=Math.floor(x), fz=Math.floor(z);
  for (let i=0;i<3;i++) {
    const py=i===0?base:i===1?base-1:base+1;
    const h=hasSurfaceXYZ ? t.surfaceAtXYZ(fx,py,fz) : t.surfaceAt({x,y:py,z});
    if (h===null || Math.abs(h-refY)>maxDelta) continue;
    if ((hasAtXYZ ? t.atXYZ(x,Math.floor(h),z) : t.at({x,y:Math.floor(h),z})).isWater) continue;
    const sup=hasAtXYZ ? t.atXYZ(x,Math.floor(h-1e-6),z) : t.at({x,y:Math.floor(h-1e-6),z});
    if (top(sup) && (hasClearXYZ ? t.hasBodyClearanceXYZ(x,py,z,h) : t.hasBodyClearance({x,y:py,z},h))) return {x,y:h,z};
  }
  return null;
}

function bank(t: any,p: any) {
  return !!bankAt(t,p.x,p.y,p.z,.02);
}

// Traverse the entire horizontal player footprint, including both shoulder
// columns of a diagonal. Each exposed column needs a known, bounded bottom.
function* columns(a: any,b: any,half=.315) {
  for (let x=Math.floor(Math.min(a.x,b.x)-half);x<=Math.floor(Math.max(a.x,b.x)+half);x++)
    for (let z=Math.floor(Math.min(a.z,b.z)-half);z<=Math.floor(Math.max(a.z,b.z)+half);z++)
      if (crossesBox({...a,y:0},{...b,y:0},[x-half,-1,z-half,x+1+half,1,z+1+half])) yield {x,z};
}
const depthLimit=(spec: any)=>Math.min(2,spec.maxDropDown);
function inspect(t: any,m: any,spec: any,collect=false): any {
  const {from,takeoff,landing,runUpCells,runOutCells}=m, a=center(takeoff), b=center(landing);
  const dy=landing.y-takeoff.y, maxDrop=depthLimit(spec);
  if (!spec.allowParkour || !spec.allowSprint || !Number.isFinite(from.y) ||
      dy < -maxDrop-.05 || m.extended && !spec.allowLongParkour || m.kind==='vault' && spec.allowSprintJump===false) return null;
  let view=t;
  const readings=new Map(), bounds=[Infinity,Infinity,Infinity,-Infinity,-Infinity,-Infinity];
  if (collect) {
    view=Object.create(t);
    const baseAtXYZ=typeof t.atXYZ==='function';
    const fastAtXYZ=(px: number, py: number, pz: number)=>{
      const cx=Math.floor(px), cy=Math.floor(py), cz=Math.floor(pz);
      const id=`${cx},${cy},${cz}`;
      let block=readings.get(id);
      if (block!==undefined) return block;
      block=baseAtXYZ ? t.atXYZ(cx,cy,cz) : t.at({x:cx,y:cy,z:cz});
      readings.set(id,block);
      if (cx<bounds[0]) bounds[0]=cx;
      if (cx>bounds[3]) bounds[3]=cx;
      if (cy<bounds[1]) bounds[1]=cy;
      if (cy>bounds[4]) bounds[4]=cy;
      if (cz<bounds[2]) bounds[2]=cz;
      if (cz>bounds[5]) bounds[5]=cz;
      return block;
    };
    const ownAt=(p: any)=>fastAtXYZ(p.x,p.y,p.z);
    view.at=ownAt;
    view._atPaired=ownAt;
    view._atXYZ=fastAtXYZ;
    view.atXYZ=function(px: number, py: number, pz: number) {
      if (this.at===ownAt) return fastAtXYZ(px,py,pz);
      if (this._atPaired===this.at && this._atXYZ) return this._atXYZ(px,py,pz);
      return this.at({x:px,y:py,z:pz});
    };
  }
  const viewAtXYZ=typeof view.atXYZ==='function';
  const isFarmUnder = (p: any) => p && (viewAtXYZ
    ? view.atXYZ(p.x, Math.floor(p.y - 1e-6), p.z)
    : view.at({ x: p.x, y: Math.floor(p.y - 1e-6), z: p.z })).name === 'farmland';
  if (![...runUpCells,...(m.firstBank?[m.firstBank]:[]),landing,...runOutCells].every(p=>bank(view,p)) ||
      isFarmUnder(landing) || isFarmUnder(m.firstBank) || isFarmUnder(runOutCells[0]) ||
      !groundCorridor(view,center(from),a) || !groundCorridor(view,b,center(runOutCells.at(-1)))) return null;
  if (m.firstBank && !groundCorridor(view,center(m.firstBank),b)) return null;
  if (m.kind==='vault' && !sweptBodyClear(view,center(from),a,{height:3.052,dry:true})) return null;
  // Apex is measured from takeoff, even on a descending arc. Price deep pits,
  // water, or lava underneath as risk penalties rather than hard-banning them.
  const roof=Math.floor(Math.max(a.y+1.252,b.y)+1.8), minFlightY=Math.floor(Math.min(a.y,b.y));
  const hurdle=m.kind==='vault' && m.firstBank ? offset(m.firstBank,-Math.sign(landing.x-takeoff.x),0,-Math.sign(landing.z-takeoff.z)) : null;
  let riskMs=0;
  for (const {x,z} of columns(a,b)) {
    const betweenBanks=(x!==takeoff.x || z!==takeoff.z) && (x!==landing.x || z!==landing.z);
    for (let y=roof;y>=minFlightY;y--) {
      const s=viewAtXYZ ? view.atXYZ(x,y,z) : view.at({x,y,z});
      if (!s.loaded || s.fenced) return null;
      if (!betweenBanks) {
        if (y>=Math.ceil(x===takeoff.x && z===takeoff.z ? a.y : b.y) && (forbidden(s) || s.isWater || s.shapes.length)) return null;
        continue;
      }
      if (hurdle && x===hurdle.x && z===hurdle.z && y===Math.floor(a.y)) {
        if (!top(s) || s.isFalling || s.maxY>1) return null;
        continue;
      }
      if (y>=Math.floor(a.y)) {
        if (!clear(s)) return null;
      } else {
        if (forbidden(s) || (s.shapes.length && y+s.maxY>Math.floor(a.y))) return null;
        if (s.isWater) riskMs=Math.max(riskMs,120);
      }
    }
    const lip=viewAtXYZ ? view.atXYZ(x,minFlightY-1,z) : view.at({x,y:minFlightY-1,z});
    if (!lip.loaded || lip.fenced || lip.maxY>1) return null;
    for (let d=1;d<=3;d++) {
      const s=viewAtXYZ ? view.atXYZ(x,minFlightY-d,z) : view.at({x,y:minFlightY-d,z});
      if (!s.loaded || s.fenced) return null;
    }
    if (betweenBanks) {
      let colRisk=0, settled=false;
      for (let d=1;d<=6;d++) {
        const s=viewAtXYZ ? view.atXYZ(x,minFlightY-d,z) : view.at({x,y:minFlightY-d,z});
        if (!s.loaded) break;
        if (s.isLava || s.isHazard) { colRisk=450; settled=true; break; }
        if (s.isWater) { colRisk=Math.max(colRisk,120); settled=true; break; }
        if (s.shapes.length) {
          const drop=a.y-(minFlightY-d+s.maxY);
          if (drop>3) colRisk=Math.max(colRisk,300);
          settled=true; break;
        }
      }
      if (!settled) colRisk=Math.max(colRisk,300);
      riskMs=Math.max(riskMs,colRisk);
    }
  }
  if (!collect) return true;
  return {bounds,riskMs,signature:[m.kind,key(from),key(takeoff),key(landing),
    ...Array.from(readings.values(),s=>s.stateId??s.name)].join('/')};
}

function candidate(t: any,from: any,takeoff: any,landing: any,dx: any,dz: any,kind: any,extended: any,spec: any,goal: any) {
  const run=Math.max(Math.abs(takeoff.x-from.x),Math.abs(takeoff.z-from.z));
  const runUpCells=[point(from)];
  for (let i=1;i<=run;i++) {
    const step=bankAt(t,from.x+i*dx,from.y,from.z+i*dz,.15);
    if (!step) return null;
    runUpCells.push(step);
  }
  const realTakeoff=runUpCells.at(-1);
  const out=bankAt(t,landing.x+dx,landing.y,landing.z+dz,.15);
  if (!out) return null;
  const runOutCells=[out];
  const terminal=goal?.target && same(landing,goal.target);
  const cost=(run*Math.hypot(dx,dz)*165)+(landing.y>from.y?470:landing.y<from.y?780:600)+
    (terminal?100:235);
  const m={from:point(from),takeoff:realTakeoff,landing,runUpCells,runOutCells,kind,extended,
    ...(kind==='vault' && {firstBank:bankAt(t,landing.x-dx,landing.y,landing.z-dz,.15) ?? offset(landing,-dx,0,-dz)}),
    cost:cost+(kind==='vault'?450:0),maxDropDown:depthLimit(spec)};
  const proof=inspect(t,m,spec,true);
  if (!proof) return null;
  m.cost+=proof.riskMs;
  return Object.assign(m,proof);
}

export function* parkourCandidates(t: any,from: any,spec: any,goal: any) {
  if (!spec.allowParkour || !spec.allowSprint || from.medium && from.medium!=='ground' ||
      !Number.isFinite(from.y) || !bank(t,from)) return;
  for (const [dx,dz] of dirs) {
    const diag=!!(dx && dz);
    const gapRun=spec.allowLongParkour?2:1;
    for (let run=0;run<=(!diag && spec.allowSprintJump!==false?6:gapRun);run++) {
      const takeoff=bankAt(t,from.x+run*dx,from.y,from.z+run*dz,.15);
      if (!takeoff) break;
      const nearSame=bankAt(t,takeoff.x+dx,takeoff.y,takeoff.z+dz,.15);
      if (nearSame) continue; // ordinary unbroken floor gets no arc tests
      if (diag) {
        for (const dy of [1,-1,-2]) {
          const landing=bankAt(t,takeoff.x+dx,takeoff.y+dy,takeoff.z+dz,.25);
          if (!landing) continue;
          const m=candidate(t,from,takeoff,landing,dx,dz,'diagonal',false,spec,goal);
          if (m) yield m;
        }
        if (!spec.allowLongParkour) break;
      }
      const nearCell={x:takeoff.x+dx,y:Math.floor(takeoff.y),z:takeoff.z+dz};
      const obstacle=t.at(nearCell);
      if (!diag && top(obstacle) && !obstacle.isFalling && top(t.at(offset(nearCell,0,-1,0)))) {
        const landing=bankAt(t,nearCell.x+2*dx,takeoff.y,nearCell.z+2*dz,.15);
        if (run>=4 && spec.allowSprintJump!==false && landing) {
          const m=candidate(t,from,takeoff,landing,dx,dz,'vault',false,spec,goal);
          if (m) yield m;
        }
        break;
      }
      // Locate the first exposed landing beyond a depression. Never leapfrog
      // a same-height floor to disguise a longer jump as a short gap.
      if (run>gapRun) break;
      for (let gap=1;gap<=(spec.allowLongParkour && !diag?3:2);gap++) {
        const trough={x:takeoff.x+gap*dx,y:Math.floor(takeoff.y),z:takeoff.z+gap*dz};
        if (forbidden(t.at(trough)) || t.at(trough).shapes.length || top(t.at(offset(trough,0,-1,0)))) break;
        if (gap===3 && run<2) break;
        const farX=trough.x+dx, farZ=trough.z+dz;
        const dys=spec.allowLongParkour && gap<3?[0,1,-1,-2]:[0];
        const seenLandings=new Set();
        for (const dy of dys) {
          const landing=bankAt(t,farX,takeoff.y+dy,farZ,spec.allowLongParkour && dy===0?.55:.25);
          if (!landing) continue;
          const lk=key(landing)+':'+landing.y;
          if (seenLandings.has(lk)) continue;
          seenLandings.add(lk);
          const realDy=landing.y-takeoff.y;
          if (realDy>1.05 || realDy<-2.05) continue;
          // An exposed lower bank must actually rise above the last creek bed.
          if (realDy<-.5 && top(t.at(offset(trough,0,Math.floor(realDy)-1,0))) && !t.at(offset(trough,0,Math.floor(realDy),0)).isWater) continue;
          const isLong=!!(diag || Math.abs(realDy)>.55 || gap===3);
          const m=candidate(t,from,takeoff,landing,dx,dz,'gap',isLong,spec,goal);
          if (m) yield m;
        }
      }
      break;
    }
  }
}

export function verifyParkour(terrain: any,macro: any,spec: any) {
  const proof=inspect(terrain,macro,spec,true);
  return !!proof && macro.signature===proof.signature;
}

const neutral=()=>({forward:false,back:false,left:false,right:false,jump:false,sprint:false,sneak:false});
const unknown=Symbol('unknown block');
function simulation({bot,terrain,entities,verifier,memory,macro}: any) {
  if (!bot?.physics?.simulatePlayer || !bot.version || !bot.entity?.position?.clone ||
      !bot.entity.velocity?.clone || !bot.inventory?.slots || !bot.entity.effects) return null;
  const cache=new Map(), view=Object.create(terrain), pose={width:bot.entity.width??.6,height:bot.entity.height??1.8,dry:true};
  const raw=(p: any)=>{
    const c=cell(p), k=key(c);
    if (cache.has(k)) return cache.get(k);
    const b=verifier?.uncertainCells?.has(k) || memory?.pendingDoors?.has(k) ? null :
      bot.blockAt(new Vec3(c.x,c.y,c.z),false);
    cache.set(k,b);return b;
  };
  const simAtXYZ=(px: number, py: number, pz: number)=>raw({x:px,y:py,z:pz})?(typeof terrain.atXYZ==='function'?terrain.atXYZ(px,py,pz):terrain.at({x:px,y:py,z:pz})):terrain.describe(null);
  const simOwnAt=(p: any)=>raw(p)?terrain.at(p):terrain.describe(null);
  view.at=simOwnAt;
  view._atPaired=simOwnAt;
  view._atXYZ=simAtXYZ;
  view.atXYZ=function(px: number, py: number, pz: number) {
    if (this.at===simOwnAt) return simAtXYZ(px,py,pz);
    if (this._atPaired===this.at && this._atXYZ) return this._atXYZ(px,py,pz);
    return this.at({x:px,y:py,z:pz});
  };
  const t=view.cached(), world={getBlock:(p: any)=>{
    const b=t.at(p);
    if (!b.loaded || b.fenced) throw unknown;
    return raw(p);
  }};
  const footprint=new Set(Array.from(columns(center(macro.from),center(macro.runOutCells.at(-1))),p=>p.x+','+p.z));
  return {
    terrain:t,
    state(initial?: any) {
      const s=initial?{...initial,pos:initial.pos.clone(),vel:initial.vel.clone()}:new PlayerState(bot,neutral());
      const id=bot.physics.movementSpeedAttribute, speed=s.attributes?.[id];
      if (speed) s.attributes={...s.attributes,[id]:{...speed,modifiers:(speed.modifiers??[]).map((m: any)=>({...m}))}};
      return s;
    },
    tick(s: any,controls: any) {
      const before=s.pos.clone();
      s.control=controls;
      try { bot.physics.simulatePlayer(s,world); } catch (err) { if (err===unknown) return false;throw err; }
      for (const {x,z} of columns(before,s.pos,pose.width/2+.015)) if (!footprint.has(x+','+z)) return false;
      return !s.isInLava && !s.isInWater && !s.isInWeb && !s.isCollidedHorizontally &&
        !(s.isCollidedVertically && !s.onGround) && sweptBodyClear(t,before,s.pos,pose) &&
        !entities?.blocksSweep(before,s.pos,pose.width,pose.height);
    }
  };
}

function bankFoot(p: any,m: any) {
  return Math.abs(p.y-m.takeoff.y)<.08 && m.runUpCells.some((c: any)=>c.x===Math.floor(p.x) && c.z===Math.floor(p.z) && Math.abs(p.y-c.y)<.08);
}

export function forecastBankStep(ctx: any,controls: any) {
  const sim=simulation(ctx);
  if (!sim || controls.jump || ctx.bot.jumpQueued) return false;
  const s=sim.state(), m=ctx.macro;
  return bankFoot(s.pos,m) && sim.tick(s,{...neutral(),...controls}) && bankFoot(s.pos,m) && canCoast(sim,s,m);
}

export function forecastParkour(ctx: any) {
  const {macro:m}=ctx, sim=simulation(ctx);
  if (!sim) return null;
  if (!verifyParkour(sim.terrain,m,{allowParkour:true,allowSprint:true,allowLongParkour:true,maxDropDown:m.maxDropDown})) return null;
  return crossing(sim,m,sim.state());
}

function crossing(sim: any,m: any,initial: any) {
  if (!initial.onGround || initial.isInWater || initial.isInLava || initial.isInWeb ||
      initial.jumpQueued || initial.jumpTicks>0 || !bankFoot(initial.pos,m)) return null;
  const dest=center(m.landing), dx=dest.x-(m.takeoff.x+.5), dz=dest.z-(m.takeoff.z+.5), len=Math.hypot(dx,dz);
  const ux=dx/len, uz=dz/len, delta=Math.atan2(-ux,-uz)-initial.yaw;
  if (Math.abs(Math.atan2(Math.sin(delta),Math.cos(delta)))>.06 ||
      initial.vel.x*ux+initial.vel.z*uz<.045) return null;
  // Short arcs and vaults may need an unboosted takeoff. Try bounded
  // impulse/air-control schedules; only a fully simulated landing AND stop
  // is returned. The live executor replays exactly these controls by tick.
  const SCHEDULES: [boolean, number, boolean][]=[
    [true,20,false],[true,8,false],[true,6,false],[true,4,false],
    [true,4,true],[true,10,false],[false,20,false],[false,8,true],
  ];
  for (const [boost,cut,brakeAir] of SCHEDULES) {
      const s=sim.state(initial), frames=[];
      let landingTick=-1;
      for (let i=0;i<35;i++) {
        const along=s.vel.x*ux+s.vel.z*uz, left=(dest.x-s.pos.x)*ux+(dest.z-s.pos.z)*uz;
        const ctrl=neutral();
        if (landingTick<0) {
          ctrl.jump=i===0;ctrl.forward=i<cut;ctrl.sprint=boost && ctrl.forward;
          ctrl.back=!ctrl.forward && brakeAir && along>.055;
        } else {
          ctrl.back=along>Math.max(.03,left*.6) || left<-.16 && along>-.09;
          ctrl.forward=left>.16 && !ctrl.back && along<.08;
        }
        if (!sim.tick(s,ctrl)) break;
        frames.push(frame(s,ctrl));
        const over=Math.floor(s.pos.x)===m.landing.x && Math.floor(s.pos.z)===m.landing.z && Math.abs(s.pos.y-m.landing.y)<.02;
        if (s.onGround) {
          if (!over || i===0) break;
          if (landingTick<0) landingTick=i;
          if (Math.hypot(s.vel.x,s.vel.z)<.035 && Math.hypot(dest.x-s.pos.x,dest.z-s.pos.z)<.30 &&
              groundCorridor(sim.terrain,s.pos,offset(s.pos,s.vel.x*2.5,0,s.vel.z*2.5))) return {frames,landingTick};
        } else if (landingTick>=0 || s.pos.y<Math.min(m.takeoff.y,m.landing.y)-.01) break;
      }
    }
  return null;
}

// A full cube is wider than the high part of an ordinary sprint arc. Build
// momentum on solid ground first, then certify the actual crossing AGAIN
// from the observed touchdown (not the predicted velocity or A* label).
export function forecastRunUpHop(ctx: any) {
  const {macro:m}=ctx;
  if (m.kind!=='vault') return null;
  const sim=simulation(ctx);
  if (!sim || !verifyParkour(sim.terrain,m,{allowParkour:true,allowSprint:true,allowLongParkour:true,maxDropDown:m.maxDropDown})) return null;
  const initial=sim.state(), a=center(m.takeoff), dist=Math.hypot(initial.pos.x-a.x,initial.pos.z-a.z);
  if (!initial.onGround || initial.jumpTicks>0 || initial.jumpQueued || dist<3.7 || dist>5.5 || !bankFoot(initial.pos,m)) return null;
  const dx=Math.sign(m.landing.x-a.x),dz=Math.sign(m.landing.z-a.z);
  const speed=initial.vel.x*dx+initial.vel.z*dz;
  const plane=(p: any)=>({x:p.x,y:m.from.y,z:p.z});
  // Rank flat preparation arcs cheaply using nominal drag. The estimate is
  // only a filter; both real arcs and passive braking still run in the pinned
  // simulator. Varying the air acceleration locates a sub-tick launch window.
  const schedules=[];
  const leads=[[],[false],[true],[false,true],[true,false],[false,false],[false,true,true]];
  for (const lead of leads) {
    let at=-dist,vel=speed;
    for (const sprint of lead) {vel+=sprint ? .1274 : .098;at+=vel;vel*=.546;}
    for (let mask=0;mask<2048;mask++) {
      let x=at,v=vel;
      for (let i=0;i<12;i++) {
        v+=i===0 ? .3274 : (mask & (1<<(i-1))) ? .0196 : .02548;
        x+=v;v*=i===0 ? .546 : .91;
      }
      let flight=x,u=v,near!: number;
      for (let i=0;i<8;i++) {
        u+=i===0 ? .3274 : .02548;flight+=u;u*=i===0 ? .546 : .91;
        if (i===2) near=flight;
      }
      const margin=Math.min(.185-near,flight-1.801);
      if (margin>-.006) schedules.push({lead,mask,margin});
    }
  }
  schedules.sort((a,b)=>b.margin-a.margin);
  for (const {lead,mask} of schedules.slice(0,5)) {
    const s=sim.state(initial), frames=[];
    let ready=true;
    for (const sprint of lead) {
      const ctrl={...neutral(),forward:true,sprint};
      if (!sim.tick(s,ctrl) || !bankFoot(s.pos,m) || !canCoast(sim,s,m)) {ready=false;break;}
      frames.push(frame(s,ctrl));
    }
    if (!ready) continue;
    for (let i=0;i<18;i++) {
      const p=s.pos.clone(),ctrl=neutral();
      ctrl.jump=i===0;ctrl.forward=true;ctrl.sprint=i===0 || !(mask & (1<<(i-1)));
      if (!sim.tick(s,ctrl) || !groundCorridor(sim.terrain,plane(p),plane(s.pos)) ||
          !m.runUpCells.some((c: any)=>c.x===Math.floor(s.pos.x) && c.z===Math.floor(s.pos.z))) break;
      frames.push(frame(s,ctrl));
      if (s.onGround) {
        if (i && bankFoot(s.pos,m) && canCoast(sim,s,m) && crossing(sim,m,s)) return {frames,landingTick:frames.length-1};
        break;
      }
    }
  }
  return null;
}

function frame(s: any,controls: any) {
  return {position:point(s.pos),velocity:point(s.vel),onGround:s.onGround,controls};
}
function canCoast(sim: any,initial: any,m: any) {
  const s=sim.state(initial),ctrl=neutral();
  for (let i=0;i<15;i++) {
    if (!sim.tick(s,ctrl) || !bankFoot(s.pos,m)) return false;
    if (s.onGround && Math.hypot(s.vel.x,s.vel.z)<.005 && bank(sim.terrain,cell(s.pos))) return true;
  }
  return false;
}

export function forecastBankApproach(ctx: any) {
  const sim=simulation(ctx),m=ctx.macro;
  if (!sim || m.kind==='vault') return null;
  const initial=sim.state();
  // At the last safe approach tick a full sprint step can overshoot a valid
  // launch state. Try a small number of real pacing inputs, certifying the
  // passive stop at each intermediate state before returning any controls.
  for (const first of [{forward:true},{},{forward:true,sneak:true},{forward:true,sprint:true}]) {
    const s=sim.state(initial),frames=[];
    for (let i=0;i<5;i++) {
      const ctrl={...neutral(),...(i===0?first:{forward:true,sprint:true})};
      if (!sim.tick(s,ctrl) || !bankFoot(s.pos,m) || !canCoast(sim,s,m)) break;
      frames.push(frame(s,ctrl));
      if (crossing(sim,m,s)) return {frames};
    }
  }
  return null;
}
