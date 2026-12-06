import { SURVIVAL_RULES_1201 } from '../../contracts/index.js';
import { pickaxeTier } from '../../contracts/item-catalog.js';
import { freeStorageFor, STORAGE_SLOTS_END, STORAGE_SLOTS_START } from '../inventory/capacity.js';
import { cell, distance, key, offset } from '../navigation/terrain.js';
import { WorldGeometry } from '../navigation/work-geometry.js';
import { cachedScanColumns } from '../scan-around.js';
import { isEyeSubmerged } from './work-quote.js';

const SIDES=[[1,0],[-1,0],[0,1],[0,-1]];
const RADIUS=4;
const isTarget=(name: any)=>name?.endsWith('_ore') || name==='ancient_debris';
const isFire=(b: any)=>['fire','soul_fire','campfire','soul_campfire','magma_block'].includes(b.name);
const open=(b: any)=>b.loaded && !b.fenced && !b.isWater && !b.isHazard && !b.shapes.length;

export function journeyHints(lastDeathHint: any,home: any) {
  return {
    ...(lastDeathHint && {lastDeathHint}),
    ...(home && {homeHint:{pos:{x:home.x,y:home.y,z:home.z},dimension:home.dimension??'overworld',source:'profile',hintOnly:true}}),
  };
}

function inventorySummary(ledger: any,data: any,drops: any) {
  const totalFreeFor=Object.create(null), stacks=ledger.slots;
  let emptySlots=0, best: any=null;
  for (let i=STORAGE_SLOTS_START;i<=STORAGE_SLOTS_END;i++) {
    const item=stacks.get(i);
    if (!item) emptySlots++;
  }
  for (const item of stacks.values()) {
    const name=item.name, tier=pickaxeTier(name);
    if (!tier) continue;
    const max=data.itemsByName[name]?.maxDurability;
    const remaining: any=max==null?null:Math.max(0,max-(item.damage??item.durabilityUsed??0));
    if (remaining===0 || best && (tier<best.tier || tier===best.tier && remaining<=best.remaining)) continue;
    best={name,tier,remaining};
  }
  for (const drop of drops.slice(0,8)) {
    const room=freeStorageFor(ledger,{...drop,name:drop.item},data);
    totalFreeFor[drop.item]=Math.min(totalFreeFor[drop.item]??room,room);
  }
  return {
    tools:{bestPickaxe:best?.name??null,bestTier:best?.tier??0,remainingUses:best?.remaining??null,
      lowDurability:best?.remaining!=null && best.remaining<=8},
    capacity:{emptySlots,totalFreeFor,full:emptySlots===0},
  };
}

export class TacticalContext {
  declare rev: number;
  declare dirty: boolean;
  declare friction: any[];
  declare targets: any[];
  declare oreTargets: any[];
  declare targetCoverage: any;
  declare revision: any;
  declare frame: any;

  constructor() {
    this.rev=0;
    this.dirty=true;
    this.friction=[];
    this.targets=[];
    this.oreTargets=[];
    this.frame=null;
  }
  due(now: any,revision: any,interval: any) {
    return this.dirty || revision!==this.revision || now<this.frame.sampledAt || now-this.frame.sampledAt>=interval;
  }
  read(epoch: any,dimension: any) {
    return !this.dirty && this.frame?.epoch===epoch && this.frame.dimension===dimension ? structuredClone(this.frame) : null;
  }
  rememberTargets(matches: any,feet: any) {
    if (!feet || !matches?.length) return;
    const mapped=matches.map((m: any)=>({block:m.block,pos:m.pos??m.samplePos}))
      .filter((m: any)=>m.block && m.pos && distance(m.pos,feet)<=10).slice(0,16);
    if (!mapped.length) return;
    const ores=mapped.filter((m: any)=>isTarget(m.block));
    if (ores.length) {
      const merged=new Map(this.oreTargets.filter((m: any)=>distance(m.pos,feet)<=12).map((m: any)=>[key(m.pos),m]));
      for (const o of ores) merged.set(key(o.pos),o);
      this.oreTargets=[...merged.values()].slice(0,16);
    }
    const general=mapped.filter((m: any)=>!isTarget(m.block));
    if (general.length) {
      this.targets=general;
    } else if (!this.targets.length) {
      this.targets=ores;
    }
    // Array metadata on WorldQuery results is deliberately non-enumerable.
    this.targetCoverage=matches.coverage && {...matches.coverage};
    this.dirty=true;
  }
  invalidate(pos: any,column=false) {
    const frame=this.frame;
    if (!frame || !pos) { this.dirty=true; return; }
    const from=cell(frame.pose);
    const inRoom=column
      ? Math.abs(Math.floor(pos.x/16)-Math.floor(from.x/16))<=1 && Math.abs(Math.floor(pos.z/16)-Math.floor(from.z/16))<=1
      : Math.abs(pos.x-from.x)<=RADIUS && Math.abs(pos.z-from.z)<=RADIUS && pos.y>=from.y-6 && pos.y<=from.y+4;
    if (inRoom || this.targets.some(({pos:to})=>(['x','y','z'] as const).every(axis=>{
      if (column && axis==='y') return true;
      const low=Math.min(from[axis],to[axis])-1, high=Math.max(from[axis],to[axis])+2;
      return column ? Math.floor(pos[axis]/16)>=Math.floor(low/16) && Math.floor(pos[axis]/16)<=Math.floor(high/16)
        : pos[axis]>=low && pos[axis]<=high;
    }))) this.dirty=true;
  }
  record(cap: any,reason: any,pos: any,at: any) {
    if (!reason) return;
    const entry={cap,reason:String(reason).slice(0,80),posKey:pos?key(cell(pos)):null,at};
    this.friction=this.friction.filter(f=>f.cap!==entry.cap || f.reason!==entry.reason || f.posKey!==entry.posKey);
    this.friction.push(entry);
    if (this.friction.length>24) this.friction.shift();
    this.dirty=true;
  }
  sample({epoch,dimension,now,entity,terrain:t,world,query,ledger,data,drops=[],threatSample,revision,lastDeathHint,home,ultrawarm=false}: Record<string, any>) {
    const {feet,eyeHeight}=WorldGeometry.pose(entity);
    const here=cell(feet), foot=t.at(here), eye=offset(feet,0,eyeHeight,0);
    const below=t.at(offset(here,0,-1,0));
    const contact=foot.isHazard ? foot.name :
      feet.y-here.y<.05 && below.isHazard && below.maxY===1 ? below.name : null;
    const yaw=Number.isFinite(entity.yaw)?entity.yaw:0, pitch=Number.isFinite(entity.pitch)?entity.pitch:0;
    const inWater=Boolean(entity.isInWater || foot.isWaterVolume);
    const known=new Map([...this.targets,...this.oreTargets].map(hit=>[key(hit.pos),hit]));
    const add=(block: any,pos: any)=>known.set(key(pos),{block,pos});
    const loaded=new Set(), chunks=new Set();
    let loadedCells=0,cells=0,nearbyLava=false,nearbyWater=false,nearFire=false;
    for (let dx=-RADIUS;dx<=RADIUS;dx++) for (let dz=-RADIUS;dz<=RADIUS;dz++) {
      const col=offset(here,dx,0,dz), chunk=`${Math.floor(col.x/16)},${Math.floor(col.z/16)}`;
      chunks.add(chunk);
      for(let dy=-2;dy<=3;dy++){
        const pos=offset(col,0,dy,0), b=t.at(pos);
        cells++;
        if (!b.loaded || b.fenced) continue;
        loaded.add(chunk);loadedCells++;
        nearbyLava||=b.isLava;nearbyWater||=b.isWater;nearFire||=isFire(b);
        if (isTarget(b.name)) add(b.name,pos);
      }
    }
    for(const c of cachedScanColumns(world,query,here,RADIUS)){
      nearbyLava||=c.hazard==='lava';nearFire||=c.hazard==='fire';nearbyWater||=c.water;
      if(c.block && t.at(c.pos).name===c.block) add(c.block,c.pos);
    }
    const loadedRatio=loadedCells/cells;
    let headroom=0;
    for(let y=1;y<=4 && open(t.at(offset(here,0,y,0)));y++) headroom++;
    const openNeighbors=SIDES.filter(([x,z])=>open(t.at(offset(here,x,0,z))) && open(t.at(offset(here,x,1,z)))).length;
    const fluidAhead=[1,2].map(n=>t.at(offset(feet,-n*Math.sin(yaw),0,-n*Math.cos(yaw))))
      .find(b=>b.isWater || b.isLava);
    const geometry=new WorldGeometry(t), pose={feet,eyeHeight,width:entity.width,height:entity.height};
    const targets=[...known.values()].map(m=>({...m,dist:distance(feet,offset(m.pos,.5,.5,.5))}))
      .filter(m=>m.dist<=10 && t.at(m.pos).name===m.block && !t.at(m.pos).fenced)
      .sort((a,b)=>a.dist-b.dist).slice(0,8).map(m=>{
        const exposed=([...SIDES.map(([x,z])=>[x,0,z]),[0,1,0],[0,-1,0]] as [number,number,number][]).some(d=>open(t.at(offset(m.pos,...d))));
        return {...m,dist:Number(m.dist.toFixed(2)),state:geometry.hit('dig',pose,m.pos)?'visible':exposed?'exposed':'indexed'};
      });
    const threats=threatSample?.threats??[];
    let nearest=null, nearestDist=Infinity, visibleFusingCreeper=null, fuseDist=Infinity;
    for(const e of threats) {
      const d=distance(feet,e.pos);
      if(d<nearestDist){nearest=e;nearestDist=d;}
      if((e.name!=='creeper' && e.name!=='minecraft:creeper') || e.fusing!==true) continue;
      const fromEye=distance(eye,e.pos);
      if(fromEye>12 || fromEye>=fuseDist || !t.clearRay(eye,offset(e.pos,0,(e.height??1)*.6,0))) continue;
      fuseDist=fromEye;
      const {id,uuid,spawnKey,pos}=e;
      visibleFusingCreeper={id,...(uuid && {uuid}),...(spawnKey && {spawnKey}),pos,
        dist:Number(d.toFixed(2)),fusing:true,state:'visible'};
    }
    const underAttack=Boolean(threatSample?.damageWindow?.events?.some((e: any)=>e.sourceId!=null && now-e.at<=4000));
    const goldPrefix=SURVIVAL_RULES_1201.NETHER_PEACE_ARMOR_PREFIX;
    let hasGoldArmor=false;
    for (let slot=5;slot<=8;slot++) {
      const armor=ledger?.item?.(slot) ?? ledger?.armorSlots?.get(slot) ?? ledger?.slots?.get(slot);
      if (armor?.name && String(armor.name).replace(/^minecraft:/,'').startsWith(goldPrefix)) {
        hasGoldArmor=true;
        break;
      }
    }
    const shieldDisableSet=SURVIVAL_RULES_1201.SHIELD_DISABLE_MOBS;
    const shieldBreakThreat=threats.some((e: any)=>shieldDisableSet.includes(String(e?.name ?? '').replace(/^minecraft:/,'')));
    const isUltrawarm=Boolean(ultrawarm || dimension==='the_nether');
    const coverage=this.targetCoverage;
    this.revision=revision;
    this.dirty=false;
    this.frame={
      epoch,dimension,rev:++this.rev,sampledAt:now,
      ultrawarm:isUltrawarm,hasGoldArmor,shieldBreakThreat,
      pose:{...feet,yaw,pitch,onGround:entity.onGround===true,inWater,submerged:isEyeSubmerged(t,eye)},
      terrain:{mode:loadedRatio<1?'insufficient_coverage':headroom>=3 && openNeighbors>=3?'open':'enclosed',
        openNeighbors,headroom,loadedRatio:Number(loadedRatio.toFixed(3))},
      hazards:{nearbyLava,nearbyWater,nearFire,feetHazard:contact,
        fluidAhead:fluidAhead?.isLava?'lava':fluidAhead?.isWater?'water':null},
      targets,threats:{count:threats.length,nearestDist:nearest?Number(nearestDist.toFixed(2)):null,nearestName:nearest?.name??null,
        underAttack,visibleFusingCreeper},
      ...inventorySummary(ledger,data,drops),
      ...journeyHints(lastDeathHint,home),
      friction:this.friction.slice(),
      coverage:{loadedChunks:loaded.size,complete:loaded.size===chunks.size && loadedRatio===1 &&
        (!coverage || coverage.sectionsUnloaded===0 && coverage.uncertainSkipped===0)},
    };
  }
}
