import { Vec3 } from 'vec3';
import { cell, distance, hasSturdySupport, key, offset, withinPickupBox } from './terrain.js';
import { computeLocalEditSignature, localEditSignature, StanceGraph, stanceCenter, stanceKey } from './stance-graph.js';
import { crossesBox, elevationCorridor, groundCorridor, jumpCorridor, sweptBodyClear } from './corridor.js';
import { WorldGeometry } from './work-geometry.js';
import { parkourCandidates } from './parkour.js';
import { bridgeCandidates, confirmationTail, scaffoldPrep, stairCap } from './bridging.js';
import { chooseMiningTool, miningDurability, miningWear } from '../policies.js';
import { parseToolInfo } from '../world-query/tool-snapshot.js';
import { isInteractiveBlock } from '../world/driver-helpers.js';
import { computeAirMarginMs, estimateTimeToNearestAirMs, isPoseSubmerged, quoteDig } from '../world/work-quote.js';

const directions=[[1,0],[-1,0],[0,1],[0,-1]];
const diagonals=[[1,1],[1,-1],[-1,1],[-1,-1]];
export const adjacent=[[0,1,0],[0,-1,0],...directions.map(([x,z])=>[x,0,z])];
export const naturalScaffolds=[
  'cobblestone','cobbled_deepslate','dirt','netherrack','stone','deepslate','tuff','sandstone',
  'oak_planks','spruce_planks','birch_planks','jungle_planks','acacia_planks','dark_oak_planks',
  'basalt','blackstone','andesite','granite','diorite',
];
const UNBREAKABLE_OR_UTILITY_NAMES=new Set([
  'bedrock','barrier','command_block','chain_command_block','repeating_command_block',
  'structure_block','jigsaw','light','spawner','trial_spawner','budding_amethyst',
  'obsidian','crying_obsidian','reinforced_deepslate','ancient_debris','respawn_anchor',
  'dragon_egg','turtle_egg','sniffer_egg','bee_nest','beehive','farmland',
  'wheat','carrots','potatoes','beetroots','nether_wart','sugar_cane','cocoa','pumpkin_stem','melon_stem',
  'attached_pumpkin_stem','attached_melon_stem','torchflower_crop','pitcher_crop',
  'nether_portal','end_portal','end_portal_frame','end_gateway',
  'piston','sticky_piston','piston_head','moving_piston','observer',
  'tnt','conduit','end_rod','sculk_shrieker','sculk_catalyst','sculk_sensor','calibrated_sculk_sensor',
  'anvil','chipped_anvil','damaged_anvil',
]);
const UNBREAKABLE_OR_UTILITY_PATTERN=/^(infested_.*|.*_(bed|door|trapdoor|rail|piston|command_block|portal|portal_frame|shulker_box|anvil|planks|fence|fence_gate|bricks|glass|wool|carpet))$/;
const MAX_DOOR_USES=12;
const EMPTY_MAP=new Map();
const NO_AFFECTED_CELLS=Object.freeze([]);
const MAX_DIG_TIME_MS=8000;
export const EDIT_HORIZON=12;
export const breakable=b=>{
  if (!b || !b.loaded || b.fenced || b.isAir || b.isHazard || b.isWater || b.isLava ||
      b.isIce || b.isPointedDripstone || b.isClimbable) return false;
  if (b.isSoftCover || b.isFoliageObstacle) return true;
  if (!b.diggable || typeof b.hardness!=='number' || b.hardness<0 || b.hardness>10) return false;
  if (isInteractiveBlock(b.name) || UNBREAKABLE_OR_UTILITY_NAMES.has(b.name) ||
      UNBREAKABLE_OR_UTILITY_PATTERN.test(b.name)) return false;
  return true;
};
export const FASTEST_BLOCKS_PER_MS=.018; // Includes short drops, not merely ground sprint.
const BANK_MATERIALS=new Set([
  'grass_block','dirt','coarse_dirt','rooted_dirt','clay','stone','sandstone',
  'sand','red_sand','gravel','mud','podzol','mycelium','snow_block','terracotta',
  'andesite','granite','diorite','deepslate','tuff','calcite',
]);
export function safeClearance(block,{bank=false}={}) {
  return block.isSoftCover || (block.isFoliageObstacle && block.properties?.persistent!==true) ||
    block.name==='snow' || (bank && BANK_MATERIALS.has(block.name));
}

const limit=(v,d,min,max)=>Number.isFinite(v)?Math.min(max,Math.max(min,Math.floor(v))):d;
export function routeSpec(input={}) {
  if (typeof input==='string') input={mode:input};
  const wild=(input.mode??input.route)==='wilderness';
  return Object.freeze({ mode:wild?'wilderness':'safe',maxBreak:limit(input.maxBreak,wild?16:0,0,wild?32:2),
    maxPlace:limit(input.maxPlace,wild?16:0,0,wild?32:1),allowOpenDoors:input.allowOpenDoors===undefined?wild:input.allowOpenDoors===true,
    allowWater:input.allowWater===undefined || input.allowWater===true,maxDropDown:limit(input.maxDropDown,3,0,3),
    waterDrop:limit(input.waterDrop,6,0,6),firstSegmentMs:limit(input.firstSegmentMs,65,1,200),
    searchTimeoutMs:limit(input.searchTimeoutMs,2500,1,5000),
    allowSprint:input.allowSprint!==false,allowSprintJump:input.allowSprintJump!==false,
    allowParkour:input.allowParkour!==false,allowLongParkour:input.allowLongParkour!==false,
    allowBridge:wild && input.allowBridge!==false,allowPillar:wild && input.allowPillar!==false });
}
export function startMove(pos,breaks,places,opened=0) {
  const p={...pos,medium:pos.medium??'ground',cost:0,remainingBreak:breaks,remainingBlocks:places,
    remainingDoors:MAX_DOOR_USES-opened,toUse:[],toBreak:[],toPlace:[],localEditSig:''};
  return {...p,hash:stanceKey(p)};
}

// The only adaptive safe placement: dry air, a reachable natural face, and
// a breathable dry stance one step up. The same quote gates the live packet.
export function shoreFoothold(t,from,pos,pose,{airSupply,oxygenLevel,receiptMs=250,prepMs=0}={}) {
  if (from.medium!=='water' || !t.at(from).isWaterVolume || !t.at(pos).isAir) return null;
  const to={...offset(pos,0,1,0),medium:'ground'};
  if (to.y-from.y<=0 || to.y-from.y>1.25 || !t.breathable(offset(stanceCenter(to),0,1.62,0))) return null;
  const dx=pos.x-from.x,dz=pos.z-from.z;
  const bank=offset(to,dx,0,dz);
  const bankY=t.surfaceAt(offset(bank,0,1,0)) ?? t.surfaceAt(bank);
  if (bankY===null || bankY<to.y || bankY>to.y+1.25) return null;
  const allowSupport=(_p,s)=>BANK_MATERIALS.has(t.at(s).name) &&
    hasSturdySupport(t.at(s),{x:pos.x-s.x,y:pos.y-s.y,z:pos.z-s.z});
  const hit=new WorldGeometry(t).hit('place',pose,pos,{allowSupport});
  if (!hit || t.transitionBoxes(from,to).some(box=>t.obstacles(box).length)) return null;
  const settleMs=900;
  if (isPoseSubmerged(t,pose) && computeAirMarginMs({airSupply,oxygenLevel,approachMs:0,
    expectedMs:prepMs,receiptTailMs:receiptMs,timeToNearestAirMs:settleMs})<=0) return null;
  return {hit,to,bank:{...bank,y:bankY},cost:prepMs+receiptMs+settleMs};
}

// A dry rim and declared height cap are not enough to justify a dive. The
// loaded catch volume must have two still source layers and a checked dry
// outlet from its breathable surface. One oxygen unit is 15 server ticks.
export function naturalWaterLanding(t,from,to,{waterDrop=6,oxygenLevel=20,blocked=()=>false}={}) {
  const drop=from.y-to.y, below=offset(to,0,-1,0);
  if (from.medium && from.medium!=='ground' || drop<=1 || drop>waterDrop || !t.stillWater(to) || !t.stillWater(below) ||
      !t.hasBodyClearance(below) || !t.breathable(offset(stanceCenter(to),0,1.62,0))) return null;
  const a=stanceCenter(from), b=stanceCenter(to), top={...b,y:a.y};
  if (!sweptBodyClear(t,a,top,{dry:true}) || !sweptBodyClear(t,top,b) || blocked(from,to)) return null;
  const oxygen=Number.isFinite(oxygenLevel)?oxygenLevel:20;
  const maxSwim=Math.min(5,Math.floor((oxygen*750-1400)/580));
  if (maxSwim<0) return null;
  const queue=[{pos:to,steps:0}], seen=new Set([key(to)]);
  for (let i=0;i<queue.length;i++) {
    const {pos,steps}=queue[i];
    for (const [dx,dz] of directions) {
      for (const dy of [0,1,-1]) {
        const q=offset(pos,dx,dy,dz), y=t.surfaceAt(q);
        if (y===null || Math.abs(y-pos.y)>1 || t.at(q).isWater ||
            !t.breathable(offset(stanceCenter({...q,y}),0,1.62,0))) continue;
        const outlet={...q,y,medium:'ground'};
        if (!blocked(pos,outlet) && t.transitionBoxes(pos,outlet).every(box=>!t.obstacles(box).length))
          return {outlet,steps};
      }
      const q=offset(pos,dx,0,dz), k=key(q);
      if (steps<maxSwim && !seen.has(k) && t.stillWater(q) &&
          t.breathable(offset(stanceCenter(q),0,1.62,0)) && !blocked(pos,q) &&
          t.transitionBoxes(pos,q).every(box=>!t.obstacles(box).length)) {
        seen.add(k);queue.push({pos:q,steps:steps+1});
      }
    }
  }
  return null;
}

const entityTypes=new Set(['player','mob','animal','hostile','passive','water_creature','living','ambient']);
export class EntityIndex {
  constructor(entities,self) {
    this.columns=new Map(); this.entries=new Map();
    this.refresh(entities,self);
  }
  remove(e,entry) {
    this.entries.delete(e);
    for (const k of entry.cells) {
      const occupants=this.columns.get(k);
      occupants.delete(entry.box);
      if (!occupants.size) this.columns.delete(k);
    }
  }
  refresh(entities,self) {
    const seen=new Set();
    for (const e of Object.values(entities ?? {})) {
      if (!e || e===self || e.isValid===false || !e.position || e.width===0 || e.height===0 ||
          (!entityTypes.has(e.type) && !/(boat|minecart|shulker)$/.test(e.name))) continue;
      const {x,y,z}=e.position,w=e.width??.6,h=e.height??1.8;
      const previous=this.entries.get(e);
      seen.add(e);
      if (previous && previous.x===x && previous.y===y && previous.z===z && previous.w===w && previous.h===h) continue;
      if (previous) this.remove(e,previous);
      const box=[x-w/2,y,z-w/2,x+w/2,y+h,z+w/2], cells=[];
      for (let col=Math.floor(box[0]);col<=Math.floor(box[3]);col++)
        for (let row=Math.floor(box[2]);row<=Math.floor(box[5]);row++) {
          const k=col+','+row;
          let occupants=this.columns.get(k);
          if (!occupants) { occupants=new Set();this.columns.set(k,occupants); }
          occupants.add(box); cells.push(k);
        }
      this.entries.set(e,{x,y,z,w,h,box,cells});
    }
    for (const [e,entry] of this.entries) if (!seen.has(e)) this.remove(e,entry);
    return this;
  }
  occupies(to,from=to) { return this.blocksSweep(stanceCenter(from),stanceCenter(to)); }
  blocksParkour(m,width=.6,height=1.8) {
    if (!this.entries.size) return false;
    // Before an exact flight exists, enclose the whole arc (including the
    // descent on a lower bank). At takeoff the forecast sweeps tick by tick.
    const a=stanceCenter(m.takeoff), b=stanceCenter(m.landing);
    const low=Math.min(a.y,b.y), high=a.y+1.252;
    return this.blocksSweep(stanceCenter(m.from),a,width,height+(m.kind==='vault'?1.252:0)) ||
      this.blocksSweep({...a,y:low},{...b,y:low},width,height+high-low) ||
      this.blocksSweep(b,stanceCenter(m.runOutCells.at(-1)),width,height);
  }
  blocksSweep(a,b,width=.6,height=1.8) {
    const half=width/2;
    for (let x=Math.floor(Math.min(a.x,b.x)-half);x<=Math.floor(Math.max(a.x,b.x)+half);x++)
      for (let z=Math.floor(Math.min(a.z,b.z)-half);z<=Math.floor(Math.max(a.z,b.z)+half);z++)
        for (const [x0,y0,z0,x1,y1,z1] of this.columns.get(x+','+z) ?? []) {
          const box=[x0-half,y0-height,z0-half,x1+half,y1,z1+half];
          if (crossesBox(b,b,box) || (!crossesBox(a,a,box) && crossesBox(a,b,box))) return true;
        }
    return false;
  }
}

export function doorCells(t,pos) {
  const b=t.at(pos);
  return b.name?.endsWith('_door') ? [pos,offset(pos,0,b.properties.half==='upper'?-1:1,0)] : [pos];
}

export function toolAdmits(host,block,{held=false,liveCheck=true}={}) {
  const required=!(block.isSoftCover || block.isFoliageObstacle) && !!block.harvestTools?.length;
  if (!required && !held) return true;
  const types=block.harvestTools, {bot,body}=host;
  const matches=i=>!required || types.includes(i.itemId ?? host.terrain?.data?.itemsByName?.[i.name]?.id ?? i.type);
  const healthy=i=>miningDurability(i,host.terrain?.data?.itemsByName?.[i.name])>miningWear(i);
  const isToolItem=i=>{
    if (!i) return false;
    const name=i.name ?? host.terrain?.data?.items?.[i.itemId ?? i.type]?.name;
    return Boolean(parseToolInfo(name) || ['pickaxe','axe','shovel','hoe','sword','shears'].includes(i.type));
  };
  if (host.toolSnapshot || body?.toolSnapshot) {
    const {scope,inventorySeq,heldSlot,usableTools=[]}=host.toolSnapshot?.()??body.toolSnapshot();
    if (scope?.epoch!==undefined && scope.epoch!==body?.epoch) return false;
    if (liveCheck && inventorySeq!==undefined && body?.authoritativeInventorySeq &&
        inventorySeq!==body.authoritativeInventorySeq()) return false;
    if (held && !required) {
      const tool=(heldSlot!=null ? usableTools.find(i=>i.slot===heldSlot) : null)??bot?.heldItem;
      return !tool || !isToolItem(tool) || healthy(tool);
    }
    return usableTools.some(i=>matches(i) && healthy(i) && (!held || heldSlot!=null && i.slot===heldSlot));
  }
  if (body?.authoritativeItems && bot?.inventory?.slots) {
    const slot=Number.isInteger(bot.quickBarSlot)?36+bot.quickBarSlot:bot.heldItem?.slot;
    if (held && !required) return !bot.heldItem || !isToolItem(bot.heldItem) || healthy(bot.heldItem);
    return body.authoritativeItems(bot).some(i=>matches(i) && healthy(i) &&
      (!held || slot!=null && i.slot===slot && i.name===bot.heldItem?.name));
  }
  if (!required) return !bot?.heldItem || !isToolItem(bot.heldItem) || healthy(bot.heldItem);
  if (!body?.authoritativeCount) return false;
  return types.some(i=>{
    const name=host.terrain?.data?.items?.[i]?.name;
    return name && body.authoritativeCount(name)>0;
  });
}

export function miningEstimate(price,hasTool,pos,b,medium) {
  if (hasTool && !hasTool(b)) return Infinity;
  const ms=price?.(pos,medium) ?? 1500;
  return Number.isFinite(ms) && ms>=0 ? ms : Infinity;
}

const QUOTE_DIG_REASON_MAP=Object.freeze({
  policy_denied:'zone_denied',
  write_fence:'write_fence',
  unloaded:'unloaded',
  unknown_support:'unloaded',
  needs_tool:'needs_tool',
  unbreakable:'no_path',
  air:'changed',
  lava_hazard:'unsafe_edit',
  falling_hazard:'unsafe_edit',
  water_hazard:'unsafe_edit',
  water_inrush:'unsafe_edit',
  drop_hazard:'unsafe_edit',
  insufficient_air:'unsafe_edit',
  out_of_reach:'no_pose',
  occluded:'no_pose',
});

/**
 * Shared dig admission backed by Stream W's `quoteDig`, aligning planner
 * and executor checks for hazards, underwater breath margin, and reach.
 */
export function admitDigWithQuote({
  terrain,
  pose,
  targetPos,
  rawBlock=null,
  toolContext=null,
  mockedCostMs=null,
  worldProfile='local',
  dimension='overworld',
  allowWater=true,
  requireAirPocket=false,
  corridorCells=[],
  approachMs=0,
  receiptTailMs=180,
  airSupply=null,
  oxygenLevel=null,
}={}) {
  const b=terrain.at(targetPos);
  if (!b.loaded) return {ok:false,reason:'unloaded'};
  if (b.fenced || terrain.isWriteFenced?.(targetPos)) return {ok:false,reason:'write_fence'};
  if (!breakable(b) || b.isHazard || b.isWater) return {ok:false,reason:'unsafe_edit'};
  const intent={
    mcData:terrain?.data,
    worldProfile,
    dimension,
    allowWater:allowWater!==false,
    requireAirPocket:Boolean(requireAirPocket),
    corridorCells,
    approachMs,
    receiptTailMs,
    airSupply,
    oxygenLevel,
    autoApproach:false,
    diagnose:false,
    ...(mockedCostMs!=null && {
      block:{
        name:rawBlock?.name??b.name,
        hardness:rawBlock?.hardness??b.hardness??1,
        diggable:true,
        harvestTools:!b.isSoftCover && !b.isFoliageObstacle ? (rawBlock?.harvestTools??b.harvestTools) : undefined,
        canHarvest:()=>true,
        digTime:()=>mockedCostMs,
      },
    }),
  };
  if (!isPoseSubmerged(terrain,pose) && !terrain.at(pose.feet).isWater &&
      terrain.at({x:targetPos.x,y:targetPos.y+1,z:targetPos.z}).isWater) {
    return {ok:false,reason:'unsafe_edit'};
  }
  const q=quoteDig(terrain,pose,targetPos,toolContext,intent);
  if (!q.ok) {
    return {ok:false,reason:QUOTE_DIG_REASON_MAP[q.reason]??'unsafe_edit',quote:q};
  }
  const airTracked=Number.isFinite(airSupply??pose?.airSupply??toolContext?.airSupply??oxygenLevel??pose?.oxygenLevel??toolContext?.oxygenLevel);
  if (isPoseSubmerged(terrain,q.stance??pose) && airTracked && q.airMarginMs<=0) {
    return {ok:false,reason:'unsafe_edit',quote:q};
  }
  // If quoteDig picked a deeper seabed candidate while the caller's stance is floating,
  // verify the floating pose itself also retains positive breath margin.
  if (q.needsSettle && Math.abs((q.stance?.y??pose.feet.y)-pose.feet.y)>.05 && isPoseSubmerged(terrain,pose)) {
    const timeToNearestAirMs=estimateTimeToNearestAirMs(terrain,pose.feet,{eyeHeight:pose.eyeHeight??1.62});
    const expectedMs=mockedCostMs!=null?mockedCostMs:(q.stance?.grounded && pose.onGround===false?q.expectedMs*5:q.expectedMs);
    const floatMargin=computeAirMarginMs({
      airSupply:airSupply??pose.airSupply??toolContext?.airSupply??null,
      oxygenLevel:oxygenLevel??pose.oxygenLevel??toolContext?.oxygenLevel??null,
      approachMs,
      expectedMs,
      receiptTailMs,
      timeToNearestAirMs,
    });
    if (Number.isFinite(floatMargin) && floatMargin<=0) {
      return {ok:false,reason:'unsafe_edit',quote:q};
    }
  }
  return {ok:true,quote:q};
}

function groundTime(from,to,motion,ice,cruise=false) {
  const d=Math.hypot(to.x-from.x,to.z-from.z), dy=to.y-from.y;
  const walk=d*1000/(ice?3:cruise?5.612:4.317);
  // A dry chain carries momentum across cells; it does not settle at every
  // tile. A discrete parkour macro still pays its full stop and run-up cost.
  return motion==='jump'?Math.max(400,walk)+100:
    motion==='drop'?Math.max(walk,50*Math.ceil(Math.sqrt(-dy)*5))+100:walk+(ice?160:cruise?10:35);
}

const toolKey=item=>item.slot??'stock:'+item.name;
export function navigationMiningTools(host,{liveCheck=true}={}) {
  const {body,bot,terrain}=host;
  const snapshot=host.toolSnapshot?.()??body?.toolSnapshot?.();
  if (snapshot &&
      (snapshot.scope?.epoch!=null && body.epoch!==snapshot.scope.epoch ||
       snapshot.scope?.dimension!=null && host.dimension && host.dimension()!==snapshot.scope.dimension ||
       liveCheck && snapshot.inventorySeq!=null && body.authoritativeInventorySeq && body.authoritativeInventorySeq()!==snapshot.inventorySeq))
    return {items:new Map()};
  const authoritative=body?.authoritativeItems;
  const items=snapshot?.usableTools??(authoritative && bot?body.authoritativeItems(bot).filter(i=>parseToolInfo(i.name)):null);
  if (!items) return null;
  const heldSlot=snapshot?.heldSlot??(Number.isInteger(bot?.quickBarSlot)?36+bot.quickBarSlot:bot?.heldItem?.slot);
  // The aggregate tool snapshot of a discrete body may know the tool and its
  // durability but not its slot. Keep its reserve without inventing a slot.
  const rows=items.map(i=>[toolKey(i),{...i,remaining:miningDurability(i,terrain.data.itemsByName[i.name])}]);
  return {items:new Map(rows),heldSlot,rawBlock:host.rawBlock,effects:bot?.entity?.effects};
}

const centeredPose=p=>({feet:stanceCenter(p),width:.6,height:1.8,eyeHeight:1.62});
const stance=p=>({x:p.x,y:p.y,z:p.z,medium:p.medium??'ground',...(p.ice && {ice:true})});

// This view must show the cut as air, either in a planning overlay or after
// its inbound receipt. A shaft has no safe fallback if the landing disappears.
export function shaftExit(t,from,blocked=()=>false,required=null) {
  const landing=offset(from,0,-1,0), support=t.at(offset(landing,0,-1,0));
  const a=stanceCenter(from), b=stanceCenter(landing);
  if (!support.isFullBlock || !support.isSolidFloor || support.isWater || support.isIce || support.isFalling ||
      !sweptBodyClear(t,a,b,{dry:true}) || blocked(a,b)) return null;
  for (const [dx,dz] of directions) {
    const to=offset(landing,dx,0,dz), c=stanceCenter(to);
    if (required && key(to)!==key(required)) continue;
    if (groundCorridor(t,b,c) && !blocked(b,c)) return to;
  }
  return null;
}
const groundMotion=dy=>dy>.6?'jump':dy<-.6?'drop':'walk';
const SAFE_WATER_DEPTH=1;
const WATER_ENTRY_PENALTY_MS=1200;
const spend=(pool,id,n)=>{
  if (!pool?.has(id)) return pool;
  const next=new Map(pool);
  next.set(id,next.get(id)-n);
  return next;
};

export class NavigationMovements {
  constructor({terrain,spec,blockPolicy,worldProfile,dimension,memory,entities=new EntityIndex(),
    scaffold,scaffoldCount=Infinity,bridgeSupply=[],avoidDrops=[],placeConfirmTailMs,digConfirmTailMs,confirmedBase,goal,miningCost,
    hasTool,toolBudget,oxygenLevel,airSupply=null,helmet=null,effects=null,lockedCells,startPos,graph=new StanceGraph(terrain),parkourAvailable=true,sprintAvailable=false,
    goalKey='',stockRevision=''}) {
    Object.assign(this,{terrain,spec,blockPolicy,worldProfile,dimension,memory,entities,scaffold,scaffoldCount,
      bridgeSupply,avoidDrops,placeConfirmTailMs,digConfirmTailMs,confirmedBase,goal,miningCost,hasTool,toolBudget,oxygenLevel,
      airSupply,helmet,effects,lockedCells,startPos,graph,parkourAvailable,sprintAvailable,goalKey,stockRevision});
    this.denials=new Map();
    this.overlays=new WeakMap();
    this._digPriceCache=new Map();
    this._airBlock=terrain?.describe?terrain.describe('air'):null;
    const target=goal?.point ?? (goal?.kind!=='retreat' ? goal?.directTarget?.() : null);
    this.waterEntryPenalty=(target && terrain.at(target).isWaterVolume ||
      goal?.targets?.length && goal.targets.every(p=>terrain.at(p).isWaterVolume)) ? 0 : WATER_ENTRY_PENALTY_MS;
  }
  initial(start) {
    if (!this.startPos && Number.isFinite(start?.x) && Number.isFinite(start?.y) && Number.isFinite(start?.z)) {
      this.startPos={x:start.x,y:start.y,z:start.z};
    }
    if (start.scaffoldRemaining) {
      return typeof start.localEditSig==='string'?start:{...start,localEditSig:localEditSignature(start)};
    }
    const scaffoldRemaining=new Map(this.bridgeSupply.map(s=>[s.slot,s.count]));
    if (this.scaffold && !scaffoldRemaining.size) scaffoldRemaining.set(null,this.scaffoldCount);
    const remainingTools=this.toolBudget && new Map([...this.toolBudget.items].map(([slot,i])=>[slot,i.remaining]));
    const held=this.bridgeSupply.find(s=>s.held);
    return {...start,remainingBreak:start.remainingBreak??this.spec.maxBreak,remainingBlocks:start.remainingBlocks??this.spec.maxPlace,
      remainingDoors:start.remainingDoors??MAX_DOOR_USES,scaffoldRemaining,remainingTools,
      localEditSig:typeof start.localEditSig==='string'?start.localEditSig:localEditSignature(start),
      hand:held ? 'block:'+held.slot : this.toolBudget?.items.has(this.toolBudget.heldSlot)?'tool:'+this.toolBudget.heldSlot:null};
  }
  stateFor(label) {
    if (!label.changes?.size) return this;
    let view=this.overlays.get(label.changes);
    if (!view) {
      view=Object.create(this);
      const base=this.terrain, changes=label.changes;
      const overlay=Object.create(base);
      if (typeof base.hasRead==='function') {
        const localCache=new Map();
        overlay.at=p=>{
          const k=`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
          let v=localCache.get(k);
          if (v===undefined) {
            v=changes.get(k) ?? base.at(p);
            localCache.set(k,v);
          }
          return v;
        };
      } else {
        overlay.at=p=>changes.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? base.at(p);
      }
      view.terrain=overlay;
      let changedCols=changes._changedCols;
      if (!changedCols) {
        changedCols=new Set();
        for (const k of changes.keys()) {
          const first=k.indexOf(','), last=k.lastIndexOf(',');
          changedCols.add(k.slice(0,first)+k.slice(last));
        }
      }
      view.graph=new StanceGraph(overlay,this.graph,changedCols);
      this.overlays.set(label.changes,view);
    }
    return view;
  }
  terrainFor(label) { return this.stateFor(label).terrain; }
  stackView(from) {
    const view=Object.create(this.stateFor(from));
    const active=this.bridgeSupply.map(s=>({...s,count:from.scaffoldRemaining?.get(s.slot)??0,
      held:from.hand==='block:'+s.slot})).filter(s=>s.count);
    if (active.length>1) {
      const cap=Math.min(8,from.remainingBlocks??8,this.spec.maxPlace??8);
      active.sort((a,b)=>Number(b.held)-Number(a.held) || Number(b.slot>=36)-Number(a.slot>=36) || b.count-a.count || a.slot-b.slot);
      const best=[];
      let maxCount=0;
      for (const s of active) {
        if (s.count>maxCount && maxCount<cap) {
          best.push(s);
          maxCount=Math.max(maxCount,s.count);
        } else if (s.held && !best.some(x=>x.held && x.count>=Math.min(s.count,cap))) {
          best.push(s);
        }
      }
      view.bridgeSupply=best;
    } else {
      view.bridgeSupply=active;
    }
    return view;
  }
  forkView(fields={}) {
    const view=Object.create(this);
    view.denials=new Map();
    view.overlays=new WeakMap();
    view._digPriceCache=new Map();
    return Object.assign(view,fields);
  }
  canEditFrom() { return this.spec.maxBreak>0 || this.spec.maxPlace>0 || this.spec.allowOpenDoors; }
  brakingSafe(edge) {
    const {from}=edge, t=this.terrainFor(edge);
    return edge.y===from.y?groundCorridor(t,stanceCenter(from),stanceCenter(edge)):
      elevationCorridor(t,from,edge,undefined,this.spec.maxDropDown);
  }
  landingSafe(edge) {
    const t=this.terrainFor(edge), at=stanceCenter(edge);
    return t.surfaceAt(edge)===edge.y && groundCorridor(t,at,at) && !this.entities.blocksSweep(at,at);
  }
  pillarOutlet(from) {
    const t=this.terrainFor(from);
    for (const [dx,dz] of directions) for (let dy=1;dy>=-this.spec.maxDropDown;dy--) {
      const at=offset(from,dx,dy,dz), y=t.surfaceAt(at);
      if (y===null) continue;
      const to={...at,y,medium:'ground'}, a=stanceCenter(from), b=stanceCenter(to);
      if (elevationOrLevel(t,from,to,this.spec.maxDropDown) && !this.entities.blocksSweep(a,b)) return to;
    }
    return null;
  }
  denied(reason,pos,from) {
    const d=this.goal?.lowerBound?.(pos) ?? this.goal?.heuristic?.(pos) ?? 0;
    if (reason==='unloaded') {
      const fromD=from ? (this.goal?.lowerBound?.(from) ?? this.goal?.heuristic?.(from) ?? Infinity) : Infinity;
      const frontier=d<fromD+.5;
      if (this.spec.mode==='safe' && !frontier) return;
      const old=this.denials.get(reason);
      if (!old || (frontier && !old.frontier) || (frontier===old.frontier && d<old.distance)) {
        this.denials.set(reason,{distance:d,pos,frontier,from});
      }
      return;
    }
    const old=this.denials.get(reason);
    if (!old || d<old.distance) this.denials.set(reason,{distance:d,pos});
  }
  failureInfo() {
    const rank=['unconfirmed_edit','write_fence','zone_denied','missing_scaffold','edit_budget','needs_tool','unsafe_edit','no_path','unloaded'];
    const entries=[...this.denials];
    if (!entries.length) return undefined;
    const byPriority=(a,b)=>a[1].distance-b[1].distance || rank.indexOf(a[0])-rank.indexOf(b[0]);
    const specific=entries.filter(([k])=>k!=='unloaded' && k!=='no_path').sort(byPriority)[0];
    const unloaded=this.denials.get('unloaded');
    if (unloaded && (!specific || (unloaded.frontier && unloaded.distance<specific[1].distance))) {
      return ['unloaded',unloaded];
    }
    if (specific) return specific;
    const noPath=this.denials.get('no_path');
    return noPath ? ['no_path',noPath] : ['unloaded',unloaded];
  }
  failure() { return this.failureInfo()?.[0] ?? 'no_path'; }
  allowed(action,pos,empty=true,{allowReplaceable=false,isTargetReplaceable=false}={}) {
    if (this.goal?.editExcluded?.(pos)) return false;
    if (this.lockedCells?.has(key(pos)) || this.terrain?.isWriteFenced?.(pos)) {
      this.denied('write_fence',pos);return false;
    }
    const q={worldProfile:this.worldProfile,dimension:this.dimension,pos};
    if (this.goal?.forbidsEdit?.(pos) || !this.blockPolicy || (action==='use' ? !this.blockPolicy.checkUse(q).allowed :
      !this.blockPolicy.canEditForNavigation({...q,action,isTargetEmpty:empty,isTargetReplaceable,allowReplaceable}).allowed)) {
      this.denied('zone_denied',pos); return false;
    }
    return true;
  }
  jumpWitness(t,from,to) {
    return jumpCorridor(t,from,to,{blocked:(a,b)=>this.entities.blocksSweep(a,b)});
  }
  edge(from,to,kind,motion,ms,{dig=[],place=[],use=[],boxes=[],primitive=motion,outlet,
    parkour,stairJump,waterLanding,foothold,material,updates,stackSlot,tools=from.remainingTools,hand=from.hand,digTools,cutWitness}={}) {
    const t=this.terrainFor(from);
    const occupied=parkour?this.entities.blocksParkour(parkour):this.entities.occupies(to,from);
    if (occupied && (parkour || waterLanding || dig.length || use.length || place.length)) return null;
    let fromSig=null;
    if (!parkour) {
      if (this._sigFrom!==from || this._sigTerrain!==t) {
        this._sigFrom=from;
        this._sigTerrain=t;
        this._fromSig=(t.at({x:from.x,y:from.y-1,z:from.z}).stateId??'?')+'/'+(t.at(from).stateId??'?')+'/'+
          (t.at({x:from.x,y:from.y+1,z:from.z}).stateId??'?')+'/'+(t.at({x:from.x,y:from.y+2,z:from.z}).stateId??'?')+'>';
      }
      fromSig=this._fromSig;
    }
    const geometry=parkour?.signature ??
      fromSig+
      (t.at({x:to.x,y:to.y-1,z:to.z}).stateId??'?')+'/'+(t.at(to).stateId??'?')+'/'+
      (t.at({x:to.x,y:to.y+1,z:to.z}).stateId??'?')+'/'+(t.at({x:to.x,y:to.y+2,z:to.z}).stateId??'?');
    const signature=geometry+(occupied?'#entity':'')+((dig.length || place.length)?'#'+this.stockRevision:'');
    if (!from.changes?.size && this.memory?.has(from,to,signature,this.goalKey,t)) return null;
    let dropPenalty=0;
    if (this.avoidDrops?.length) {
      const a=stanceCenter(from), b=stanceCenter(to);
      const mid={x:(a.x+b.x)/2,y:(a.y+b.y)/2,z:(a.z+b.z)/2};
      for (const drop of this.avoidDrops) {
        const dp=drop?.pos??drop?.position??drop;
        if (!dp || !Number.isFinite(dp.x) || !Number.isFinite(dp.y) || !Number.isFinite(dp.z)) continue;
        const fromIn=withinPickupBox(a,dp), toIn=withinPickupBox(b,dp), midIn=withinPickupBox(mid,dp);
        if ((!fromIn && (toIn || midIn)) || (fromIn && (toIn || midIn) && distance(b,dp)<distance(a,dp)-1e-6)) {
          dropPenalty=6000;
          break;
        }
      }
    }
    const cost=Math.max(distance(from,to)/FASTEST_BLOCKS_PER_MS,ms)+(occupied?5760:0)+dropPenalty;
    let changes=from.changes;
    if (updates?.size) {
      changes=new Map(changes);
      let changedCols=from.changes?._changedCols ? new Set(from.changes._changedCols) : null;
      if (!changedCols && from.changes?.size) {
        changedCols=new Set();
        for (const k of from.changes.keys()) {
          const first=k.indexOf(','), last=k.lastIndexOf(',');
          changedCols.add(k.slice(0,first)+k.slice(last));
        }
      }
      changedCols??=new Set();
      for (const [k,b] of updates) {
        changes.set(k,b);
        const first=k.indexOf(','), last=k.lastIndexOf(',');
        changedCols.add(k.slice(0,first)+k.slice(last));
      }
      changes._changedCols=changedCols;
    }
    const expected=dig.length?new Map(dig.map(p=>[key(p),t.at(p)])):EMPTY_MAP;
    const next={...to,hash:stanceKey(to),motion,kind,primitive,cost,outlet,boxes,from:stance(from),occupied,signature,
      ...(parkour && {parkour}),...(stairJump && {stairJump}),...(waterLanding && {waterLanding}),
      ...(foothold && {foothold}),...(material && {material}),
      ...(cutWitness && {cutWitness}),
      ...(digTools?.size && {digTools}),
      changes,remainingDoors:from.remainingDoors-use.length,hand,remainingTools:tools,
      scaffoldRemaining:place.length?spend(from.scaffoldRemaining,stackSlot,place.length):from.scaffoldRemaining,
      remainingBlocks:from.remainingBlocks-place.length,remainingBreak:from.remainingBreak-dig.length,
      toBreak:dig,toPlace:place,toUse:use,expected,
      requiredSupport:{medium:from.medium??'ground',...(to.support && {landing:to.support})},
      affectedCells:dig.length || place.length || use.length ? [...dig,...place,...use] : NO_AFFECTED_CELLS,
      completionCondition:to.medium??'ground'};
    if (!changes?.size) next.localEditSig='';
    else Object.defineProperty(next,'localEditSig',{
      enumerable:true,configurable:true,
      get() {
        const sig=computeLocalEditSignature(this);
        Object.defineProperty(this,'localEditSig',{value:sig,enumerable:true,writable:true,configurable:true});
        return sig;
      },
    });
    return next;
  }
  *groundCandidates(from) {
    const {terrain:t,spec,graph}=this.stateFor(from);
    const water=t.at(from).isWaterVolume;
    const fromIce=t.at({x:from.x,y:Math.floor(from.y-.01),z:from.z}).isIce;
    const intFromY=Number.isInteger(from.y);
    const fastCardinalHits=(to,dy)=>{
      if (!intFromY || !Number.isInteger(to.y) || dy<-1 || dy>1) return null;
      const fx=from.x, fy=from.y, fz=from.z, tx=to.x, ty=to.y, tz=to.z;
      const belowF=t.at({x:fx,y:fy-1,z:fz}), belowT=t.at({x:tx,y:ty-1,z:tz});
      if (!belowF.loaded || belowF.fenced || belowF.isHazard || belowF.maxY>1 ||
          !belowT.loaded || belowT.fenced || belowT.isHazard || belowT.maxY>1) return null;
      const hits=new Map();
      const visit=(cx,cy,cz)=>{
        const b=t.at({x:cx,y:cy,z:cz});
        if (!b.loaded || b.fenced || b.isHazard || b.isWoodenDoorLike || (b.shapes.length && !b.isFullBlock)) return false;
        if (b.isFullBlock) hits.set(cx+','+cy+','+cz,{pos:{x:cx,y:cy,z:cz},b});
        return true;
      };
      for (let y=fy;y<=(dy>0?fy+2:fy+1);y++) if (!visit(fx,y,fz)) return null;
      for (let y=ty;y<=(dy<0?ty+2:ty+1);y++) if (!visit(tx,y,tz)) return null;
      return hits;
    };
    for (const [dx,dz] of directions) {
      const base=cell(offset(from,dx,0,dz));
      const lowest=from.y-Math.max(spec.maxDropDown,spec.allowWater?spec.waterDrop:0);
      const fyFloor=Math.floor(from.y), minEditFloorY=fyFloor-2;
      let blockedBelow=false;
      for (let ly=Math.floor(from.y+1.25), endY=Math.floor(lowest-1); ly>=endY; ly--) {
        if (blockedBelow && ly<minEditFloorY) break;
        const {pos:p,block:b,ground:to}=graph.layer(base.x,ly,base.z);
        if (ly<=fyFloor && b.loaded && !b.isWaterVolume && b.isFullBlock && b.maxY>=1) blockedBelow=true;
        if (!b.loaded) { if (p.y===base.y) this.denied('unloaded',p,from); yield null;continue; }
        if (b.fenced) { if (p.y===base.y) this.denied('write_fence',p); yield null;continue; }
        if (spec.allowWater && b.isWaterVolume) {
          const stepUpWater=p.y===Math.floor(from.y)+1 && (water || t.at(offset(p,0,-1,0)).isSolidFloor);
          if ((p.y<=from.y || stepUpWater) && p.y>=lowest &&
              (p.y===base.y || stepUpWater || water || !t.at(offset(p,0,1,0)).isWaterVolume)) {
            const deep=from.y-p.y>SAFE_WATER_DEPTH && !water;
            const landing=deep?naturalWaterLanding(t,from,p,{waterDrop:spec.waterDrop,oxygenLevel:this.oxygenLevel,
              blocked:(a,b)=>this.entities.occupies(b,a)}):null;
            if (deep ? landing : Math.abs(from.y-p.y)<=1.25 && t.transitionBoxes(from,p).every(box=>!t.obstacles(box).length)) {
              const motion=stepUpWater?'swim_up':deep?'dive':p.y<from.y-.6?'swim_down':'swim_horiz';
              yield {to:{...p,medium:'water'},motion,
                ms:340+Math.abs(from.y-p.y)*80+(water?0:this.waterEntryPenalty),waterLanding:landing};
            }
          }
        }
        if (!to || to.y-from.y>1.25 || from.y-to.y>spec.maxDropDown || t.at(to).isWater) { yield null;continue; }
        const dy=to.y-from.y, motion=groundMotion(dy);
        if (dy<-1 && !water && ((Number.isInteger(to.y) && (t.at(to).isFullBlock || t.at({x:to.x,y:to.y+1,z:to.z}).isFullBlock)) ||
            !t.hasBodyClearance(to))) { yield null;continue; }
        let hits=fastCardinalHits(to,dy), boxes=null;
        if (!hits) {
          boxes=t.transitionBoxes(from,to); hits=new Map();
          for (const box of boxes) for (const h of t.obstacles(box)) hits.set(key(h.pos),h);
          // A door panel can be off-center while it still blocks the next edge.
          for (let y=Math.floor(to.y);y<to.y+1.8;y++) {
            const pos={x:to.x,y,z:to.z}, v=t.at(pos);
            if (v.shapes.length && !v.isFullBlock && v.name?.endsWith('_door') && !v.properties.open) hits.set(key(pos),{pos,b:v});
          }
          if (hits.size) {
            let hasUnloaded=false, hasFenced=false, hasLoadedWall=false;
            for (const h of hits.values()) {
              if (!h.b.loaded) hasUnloaded=true;
              else if (h.b.fenced) hasFenced=true;
              else hasLoadedWall=true;
            }
            if (hasFenced) this.denied('write_fence',to);
            else if (hasUnloaded && !hasLoadedWall) this.denied('unloaded',to,from);
            else if (hasLoadedWall && spec.mode==='safe') this.denied('no_path',to);
          }
        } else if (hits.size && spec.mode==='safe') {
          this.denied('no_path',to);
        }
        if (motion==='drop' && !water && !hits.size && !this.dryDrop(t,from,to)) { yield null;continue; }
        let witness;
        if (motion==='jump' && !water && from.medium==='ground' && !hits.size) {
          witness=this.jumpWitness(t,from,to);
          if (!witness) { yield null;continue; }
        }
        const ice=to.ice || fromIce;
        const cruise=this.sprintAvailable && from.medium==='ground' && !water && !hits.size;
        if (!hits.size && !boxes) boxes=t.transitionBoxes(from,to);
        yield {to:{...to,ice},motion,ms:witness?.ms??groundTime(from,to,motion,ice,cruise),boxes,hits,stairJump:witness};
      }
    }
  }
  dryDrop(t,from,to) {
    const a=stanceCenter(from), b=stanceCenter(to), top={...b,y:a.y};
    return sweptBodyClear(t,a,top,{dry:true,pad:0}) && sweptBodyClear(t,top,b,{dry:true,pad:0});
  }
  *terrainEdges(from,t,water,blockedOut=null) {
    const allowEdit=this.canEditFrom();
    const fyFloor=Math.floor(from.y);
    const openCols=new Set();
    for (const c of this.groundCandidates(from)) {
      if (!c) yield null;
      else if (c.hits?.size) {
        if (allowEdit && c.to.y-from.y>=-1) {
          if (blockedOut) blockedOut.push(c);
          else yield this.clearanceEdit(from,c);
        } else {
          if (!allowEdit && [...c.hits.values()].every(h=>h.b.loaded && !h.b.fenced)) this.denied('no_path',c.to);
          yield null;
        }
      } else {
        if (c.to.medium==='ground' && Math.floor(c.to.y)===fyFloor) openCols.add(c.to.x+','+c.to.z);
        yield this.edge(from,c.to,c.motion,c.motion,c.ms,{boxes:c.boxes,stairJump:c.stairJump,waterLanding:c.waterLanding});
      }
    }
    if (blockedOut && openCols.size) {
      const wantHigher=this.goal?.wantHigherFor ? this.goal.wantHigherFor(from,t) :
        (this.goal?.point ? this.goal.point.y>from.y+.5 : false);
      const goalY=this.goal?.point?.y ?? this.goal?.targets?.[0]?.y;
      const wantLower=this.goal?.wantLowerFor?.(from) || Number.isFinite(goalY) && goalY<from.y-.5;
      for (let idx=blockedOut.length-1;idx>=0;idx--) {
        const c=blockedOut[idx], col=c.to.x+','+c.to.z;
        if (openCols.has(col) && ((c.to.y>from.y+.6 && !wantHigher) || (c.to.y<from.y-.6 && !wantLower))) {
          blockedOut.splice(idx,1);
        }
      }
    }
    for (const [dx,dz] of diagonals) {
      const to={...offset(from,dx,0,dz),medium:'ground'};
      const clear=!water && t.surfaceAt(to)===to.y && t.surfaceAt(offset(from,dx,0,0))===from.y &&
        t.surfaceAt(offset(from,0,0,dz))===from.y && groundCorridor(t,stanceCenter(from),stanceCenter(to));
      if (clear) yield this.edge(from,to,'walk','walk',groundTime(from,to,'walk',false,this.sprintAvailable),{primitive:'diagonal'});
      else yield null;
      if (water || from.medium!=='ground') continue;
      const high=offset(to,0,1,0), y=t.surfaceAt(high);
      if (y===null || y-from.y<=.6 || y-from.y>1.25) continue;
      const elevated={...high,y}, witness=this.jumpWitness(t,from,elevated);
      yield witness && this.edge(from,elevated,'jump','jump',witness.ms,{stairJump:witness});
    }
    for (const dy of [-1,1]) {
      const to=offset(cell(from),0,dy,0), b=t.at(to);
      if (!b.loaded || !t.hasBodyClearance(to,to.y)) continue;
      const motion=water && this.spec.allowWater && b.isWaterVolume ? (dy>0?'swim_up':'swim_down') :
        t.at(from).isClimbable && (b.isClimbable || (dy<0 && t.surfaceAt(to)===to.y))?'climb':null;
      if (motion) yield this.edge(from,{...to,medium:motion==='climb'?'climb':'water'},motion,motion,340);
    }
  }
  *parkourEdges(from,t) {
    const fy=Math.floor(from.y), checkLow=from.y-fy<=.5;
    if (t.at({x:from.x,y:fy+2,z:from.z}).shapes.length>0 || t.at({x:from.x,y:fy+3,z:from.z}).shapes.length>0) {
      let hasRunway=false;
      for (const [dx,dz] of directions) {
        if (t.at({x:from.x+dx,y:fy+1,z:from.z+dz}).isFullBlock) continue;
        if (checkLow && t.at({x:from.x+dx,y:fy,z:from.z+dz}).isFullBlock) continue;
        const y=t.surfaceAt({x:from.x+dx,y:from.y,z:from.z+dz});
        if (y!==null && Math.abs(y-from.y)<=.25) { hasRunway=true; break; }
      }
      if (!hasRunway) for (const [dx,dz] of diagonals) {
        if (t.at({x:from.x+dx,y:fy+1,z:from.z+dz}).isFullBlock) continue;
        if (checkLow && t.at({x:from.x+dx,y:fy,z:from.z+dz}).isFullBlock) continue;
        const y=t.surfaceAt({x:from.x+dx,y:from.y,z:from.z+dz});
        if (y!==null && Math.abs(y-from.y)<=.25) { hasRunway=true; break; }
      }
      if (!hasRunway) return;
    }
    for (const macro of parkourCandidates(t,from,this.spec,this.goal))
      yield macro && this.edge(from,{...macro.landing,medium:'ground'},'parkour','parkour',macro.cost,{parkour:macro});
  }
  *cutEdges(from,blockedCands) {
    for (const c of blockedCands) yield this.clearanceEdit(from,c);
  }
  *neighbors(label) {
    const from=this.initial(label);
    const t=this.terrainFor(from), water=t.at(from).isWaterVolume;
    const fx=Math.floor(from.x), fy=Math.floor(from.y), fz=Math.floor(from.z);
    const parkour=this.parkourAvailable && this.spec.allowParkour && this.spec.allowSprint && from.medium==='ground' && !water;
    if (!this.canEditFrom()) {
      // Certify the adjacent dry frontier before parkour reads farther ahead.
      // A safe prefix may commit that frontier at the end of this slice.
      yield* this.terrainEdges(from,t,water);
      if (parkour) yield* this.parkourEdges(from,t);
      return;
    }
    // Price cheap unmodified walk, step-up/down, diagonal, water, and climb edges first.
    const blockedCands=[];
    yield* this.terrainEdges(from,t,water,blockedCands);
    const sources=[];
    if (blockedCands.length) sources.push(this.cutEdges(from,blockedCands));
    if (this.goal?.wantLowerFor?.(from)) yield this.lowerShaft(from,t);
    if (from.medium==='water' && from.remainingBlocks>0) sources.push(this.shoreEdges(from));
    if (this.spec.mode==='wilderness' && from.remainingBlocks>0) {
      const hasBridgeGap=this.spec.allowBridge!==false && from.medium==='ground' &&
        directions.some(([dx,dz])=>{
          const below=t.at({x:fx+dx,y:fy-1,z:fz+dz}), atSame=t.at({x:fx+dx,y:fy,z:fz+dz});
          return below.isAir && atSame.isAir;
        });
      const canConstruct=(this.confirmedBase && stanceKey(from)===stanceKey(this.confirmedBase.from)) ||
        hasBridgeGap ||
        (this.spec.allowPillar!==false && from.medium==='ground' && Number.isInteger(from.y));
      if (canConstruct) sources.push(this.construction(from));
    }
    if (parkour) sources.push(this.parkourEdges(from,t));
    // Interleave heavy families (terrain cuts, construction, parkour) after cheap edges.
    while (sources.length) for (let i=0;i<sources.length;) {
      const {done,value}=sources[i].next();
      if (done) sources.splice(i,1);
      else { yield value;i++; }
    }
  }
  digPrice(t,from,pos,b,tools,hand,medium={grounded:true,submerged:false}) {
    if (this.hasTool && !this.hasTool(b)) return {reason:'needs_tool'};
    const budget=this.toolBudget;
    const mediumKey=`${medium.grounded!==false?1:0}${medium.submerged?1:0}`;
    const toolRemainingKey=budget && tools ? [...budget.items].map(([k,i])=>`${k}:${tools.get(k)>miningWear(i)?1:0}`).join(',') : '';
    const cacheKey=`${b.name}|${b.isSoftCover?1:0}|${b.isFoliageObstacle?1:0}|${hand??''}|${mediumKey}|${toolRemainingKey}`;
    let entry=this._digPriceCache.get(cacheKey);
    if (!entry) {
      if (budget) {
        const raw=t.source?.rawBlock ?? t.source?.blockAt;
        const items=[...budget.items.values()], tool=hand?.startsWith('tool:')?hand.slice(5):null;
        const held=tool===null?null:budget.items.get(tool)??budget.items.get(Number(tool));
        const harvestTools=!b.isSoftCover && !b.isFoliageObstacle ? t.data.blocksByName[b.name]?.harvestTools : undefined;
        const live=budget.rawBlock?.(pos)??raw?.call(t.source,new Vec3(pos.x,pos.y,pos.z),false);
        const block=live?.name===b.name && live?.stateId===b.stateId?live:(t.data.blocksByName[b.name]??b);
        const chosen=chooseMiningTool({block,items,held,harvestTools,requireHarvestTool:!!harvestTools,
          admitsItem:i=>!i || tools.get(toolKey(i))>miningWear(i),effects:budget.effects,...medium});
        if (!chosen || chosen.reason==='pickaxe_tier' || !Number.isFinite(chosen.costMs)) {
          entry={reason:'needs_tool'};
        } else if (chosen.costMs>MAX_DIG_TIME_MS) {
          entry={reason:'too_slow'};
        } else {
          const item=chosen.item, wear=miningWear(item);
          const nextHand=item?'tool:'+toolKey(item):(chosen.swap?null:hand);
          entry={price:chosen.costMs,item,wear,nextHand};
        }
      } else {
        const price=miningEstimate(this.miningCost,null,pos,b,medium);
        if (!Number.isFinite(price)) entry={reason:'needs_tool'};
        else if (price>MAX_DIG_TIME_MS) entry={reason:'too_slow'};
        else if (b.harvestTools?.length && !b.isSoftCover && !b.isFoliageObstacle && !this.hasTool) entry={reason:'needs_tool'};
        else entry={price,item:null,wear:0,nextHand:hand};
      }
      this._digPriceCache.set(cacheKey,entry);
    }
    if (entry.reason) return entry;
    return {
      price:entry.price,
      tools:entry.item?spend(tools,toolKey(entry.item),entry.wear):tools,
      hand:entry.nextHand,
      item:entry.item,
    };
  }
  clearanceEdit(from,c) {
    const t=this.terrainFor(from), {spec}=this, {to,motion,ms,hits}=c;
    const dy=to.y-from.y;
    if (dy<-1) return null;
    const maxBreak=Math.min(3,from.remainingBreak);
    if (!maxBreak && !spec.allowOpenDoors) {
      if (spec.mode==='wilderness' && from.remainingBreak<=0) {
        const first=hits.values().next().value;
        if (first) this.denied('edit_budget',first.pos);
      }
      return null;
    }
    const sorted=hits.size>1?[...hits.values()].sort((a,b)=>b.pos.y-a.pos.y ||
      Number(b.pos.x===from.x && b.pos.z===from.z)-Number(a.pos.x===from.x && a.pos.z===from.z)):[...hits.values()];
    const fromBlock=t.at(from);
    const inWater=fromBlock.isWater, inClimb=fromBlock.isClimbable;
    const allowDig=!inClimb && (spec.mode==='wilderness' || from.remainingBreak>0);
    const headY=from.y+1.62, headCell={x:Math.floor(from.x),y:Math.floor(headY),z:Math.floor(from.z)};
    const waterSurf=t.waterSurface(headCell);
    const headInWater=Boolean(t.at(headCell).isWater && (waterSurf===null || headY<waterSurf));
    const inDeepWater=from.medium==='water' || t.surfaceAt(from)!==from.y;
    const digMedium={grounded:!inDeepWater,submerged:headInWater};
    let digPre=0;
    for (const {pos,b} of sorted) {
      const targetColumn=pos.x===to.x && pos.z===to.z && pos.y>=Math.floor(to.y);
      const launchRoof=motion==='jump' && pos.x===from.x && pos.z===from.z && pos.y>=Math.floor(from.y)+2;
      if (b.fenced) { this.denied('write_fence',pos); return null; }
      if (!b.loaded || !targetColumn && !launchRoof || to.support && pos.x===to.support.x && pos.y===to.support.y && pos.z===to.support.z) return null;
      if (spec.allowOpenDoors && targetColumn && b.isWoodenDoorLike && !b.properties.open) continue;
      if (!allowDig || !breakable(b) || from.changes?.has(key(pos)) ||
          spec.mode==='safe' && !safeClearance(b,{bank:inWater && targetColumn && dy>=0})) {
        if (b.loaded && !breakable(b) && !b.isWoodenDoorLike) this.denied('no_path',pos);
        return null;
      }
      digPre++;
      if (digPre>maxBreak) { this.denied('edit_budget',pos); return null; }
    }
    const next=new Map(), digTools=new Map(), use=[], dig=[];
    let cost=0, tools=from.remainingTools, hand=from.hand;
    const tail=confirmationTail(this.digConfirmTailMs,180);
    const pose=centeredPose(from);
    const digPose={...pose,onGround:!inDeepWater,airSupply:this.airSupply,oxygenLevel:this.oxygenLevel};
    const air=this._airBlock ?? t.describe('air');
    let before=t, geom=null, bCurrent=null;
    const bAt=()=>bCurrent;
    const clearBlock=q=>{const v=before.at(q);return v.loaded && !v.shapes.length;};
    const intFromY=Number.isInteger(from.y);
    const fromColClear=intFromY && t.at({x:from.x,y:from.y-1,z:from.z}).maxY<=1 &&
      clearBlock({x:from.x,y:from.y,z:from.z}) && clearBlock({x:from.x,y:from.y+1,z:from.z});
    const fastDigHit=pos=>{
      if (!fromColClear || !bAt().isFullBlock) return null;
      const adx=Math.abs(pos.x-from.x), adz=Math.abs(pos.z-from.z);
      if (adx===0 && adz===0 && pos.y===from.y+2) return true;
      if (adx+adz===1) {
        if (pos.y===from.y || pos.y===from.y+1) return true;
        if (pos.y===from.y+2 && clearBlock({x:from.x,y:from.y+2,z:from.z})) return true;
        if (pos.y===from.y-1 && clearBlock({x:pos.x,y:from.y,z:pos.z}) && clearBlock({x:pos.x,y:from.y+1,z:pos.z})) return true;
      }
      return null;
    };
    const needBeforeOverlay=()=>motion==='jump' || motion==='drop' || use.length>0 || hits.size>1;
    const corridorCells=[from,to];
    let cumDigMs=0;
    for (const {pos,b} of sorted) {
      const id=key(pos);
      if (next.has(id)) continue;
      bCurrent=b;
      const targetColumn=pos.x===to.x && pos.z===to.z && pos.y>=Math.floor(to.y);
      if (spec.allowOpenDoors && targetColumn && b.isWoodenDoorLike && !b.properties.open) {
        const parts=doorCells(t,pos);
        if (use.length>=from.remainingDoors) { this.denied('edit_budget',pos);return null; }
        if (!parts.every(q=>this.allowed('use',q) && t.at(q).name===b.name && !t.at(q).isWater)) return null;
        use.push(pos);cost+=150+tail;
        for (const q of parts) next.set(key(q),t.describe({name:b.name,properties:{...t.at(q).properties,open:true}}));
        before=Object.create(t);
        before.at=p=>next.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? t.at(p);
        geom=null;
        continue;
      }
      if (!this.allowed('dig',pos)) return null;
      const quote=this.digPrice(t,from,pos,b,tools,hand,digMedium);
      if (!quote || quote.reason) {
        this.denied(quote?.reason==='too_slow'?'unsafe_edit':'needs_tool',pos);
        return null;
      }
      const admitted=admitDigWithQuote({
        terrain:before,
        pose:digPose,
        targetPos:pos,
        rawBlock:b,
        toolContext:null,
        mockedCostMs:quote.price,
        worldProfile:this.worldProfile,
        dimension:this.dimension,
        allowWater:spec.allowWater!==false,
        requireAirPocket:false,
        corridorCells,
        approachMs:cumDigMs,
        receiptTailMs:tail,
        airSupply:this.airSupply,
        oxygenLevel:this.oxygenLevel,
      });
      if (!admitted.ok) {
        if (admitted.reason==='no_pose') return null;
        this.denied(admitted.reason,pos);
        return null;
      }
      const waterInrush=[[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]].some(([dx,dy,dz])=>
        before.at({x:pos.x+dx,y:pos.y+dy,z:pos.z+dz}).isWater);
      if (!fastDigHit(pos) && !admitted.quote?.aim) {
        geom??=new WorldGeometry(before);
        if (!geom.hit('dig',pose,pos)) return null;
      }
      ({tools,hand}=quote);
      if (quote.item) digTools.set(id,quote.item.name);
      const stepMs=quote.price+tail;
      cumDigMs+=stepMs;
      dig.push(pos);cost+=stepMs+100 /* aim */+80 /* stability and environmental cost */+(waterInrush?250:0);
      next.set(id,air);
      if (next.size===1 && needBeforeOverlay()) {
        before=Object.create(t);
        before.at=p=>next.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? t.at(p);
        geom=null;
      }
    }
    let boxes=c.boxes;
    const cleanDig=use.length===0 && dig.length===hits.size && to.support && !next.has(key(to.support)) &&
      (to.support.y===Math.floor(to.y) || next.has(to.x+','+Math.floor(to.y)+','+to.z) || !t.at({x:to.x,y:Math.floor(to.y),z:to.z}).isSolidFloor);
    if (!cleanDig) {
      boxes??=t.transitionBoxes(from,to);
      if (before.surfaceAt(to)!==to.y || boxes.some(box=>before.obstacles(box).length)) return null;
    }
    const canFastDry=!inWater && from.medium==='ground' && cleanDig && intFromY && Number.isInteger(to.y) && !this.entities.entries.size;
    const dryCell=(cx,cy,cz)=>{
      if (next.has(cx+','+cy+','+cz)) return true;
      const b=t.at({x:cx,y:cy,z:cz});
      return !b.isWater && !b.isPointedDripstone;
    };
    let stairJump=false;
    if (motion==='jump' && !inWater && from.medium==='ground') {
      if (canFastDry && fromColClear && t.at({x:from.x,y:from.y-1,z:from.z}).isSolidFloor && !t.at(from).isSolidFloor &&
          dryCell(from.x,from.y,from.z) && dryCell(from.x,from.y+1,from.z) && dryCell(from.x,from.y+2,from.z) &&
          dryCell(to.x,to.y,to.z) && dryCell(to.x,to.y+1,to.z)) {
        stairJump={ms:Math.max(450,Math.hypot(to.x-from.x,to.z-from.z)*1000/4.317+150),crest:to.y+.02,clipped:false};
      } else {
        stairJump=this.jumpWitness(before,from,to);
        if (!stairJump) return null;
      }
    } else if (motion==='drop') {
      if (canFastDry) {
        if (!dryCell(from.x,from.y,from.z) || !dryCell(from.x,from.y+1,from.z) ||
            !dryCell(to.x,to.y,to.z) || !dryCell(to.x,from.y,to.z) || !dryCell(to.x,from.y+1,to.z)) return null;
      } else if (!this.dryDrop(before,from,to)) return null;
    }
    boxes??=t.transitionBoxes(from,to);
    const kind=dig.length?'dig':'use', primitive=dig.length ?
      (motion==='jump'?'ClearAndAscend':dy<-.6?'ClearAndDescend':'ClearAndWalk') : 'OpenAndWalk';
    return this.edge(from,to,kind,motion,cost+(stairJump?.ms??ms),
      {use,dig,boxes,primitive,updates:next,stairJump,tools,hand,digTools,
        cutWitness:dig.length && !use.length && !inWater && from.medium==='ground' && to.medium==='ground' && to.support});
  }
  lowerShaft(from,t) {
    const {spec}=this;
    if (spec.mode!=='wilderness' || spec.maxDropDown<1 || from.remainingBreak<1 ||
        from.medium!=='ground' || !Number.isInteger(from.y)) return null;
    const pos=offset(from,0,-1,0), block=t.at(pos);
    if (!block.isSolidFloor || !block.isFullBlock || !breakable(block) || !this.allowed('dig',pos)) return null;
    const updates=new Map([[key(pos),this._airBlock]]);
    const post=t.withChanges(updates), outlet=shaftExit(post,from,(a,b)=>this.entities.blocksSweep(a,b));
    if (!outlet) return null;
    const quote=this.digPrice(t,from,pos,block,from.remainingTools,from.hand);
    if (quote.reason) { this.denied(quote.reason==='needs_tool'?'needs_tool':'unsafe_edit',pos); return null; }
    const tail=confirmationTail(this.digConfirmTailMs,180);
    const admitted=admitDigWithQuote({terrain:t,pose:centeredPose(from),targetPos:pos,rawBlock:block,
      mockedCostMs:quote.price,allowWater:false,corridorCells:[from,pos,outlet],receiptTailMs:tail});
    if (!admitted.ok) { this.denied(admitted.reason,pos); return null; }
    const support=offset(pos,0,-1,0);
    return this.edge(from,{...pos,support,medium:'ground'},'dig','lower_shaft',quote.price+tail+700,{
      primitive:'LowerShaft',dig:[pos],outlet,updates,cutWitness:support,tools:quote.tools,hand:quote.hand,
      digTools:quote.item?new Map([[key(pos),quote.item.name]]):undefined,
    });
  }
  stableOutlet(from,to,primitive='walk') {
    if (key(from)===key(to)) return null;
    const t=this.terrainFor(from), motion=groundMotion(to.y-from.y);
    const stairJump=motion==='jump' && this.jumpWitness(t,from,to);
    if (motion==='jump' && !stairJump || !elevationOrLevel(t,from,to,this.spec.maxDropDown)) return null;
    return this.edge(from,to,motion,motion,stairJump?.ms??groundTime(from,to,motion,false),{primitive,stairJump});
  }
  finishMacro(from,sequence,fields) {
    const cost=sequence.reduce((n,e)=>n+e.cost,0), last=sequence.at(-1);
    return {...last,from:stance(from),kind:'place',cost,sequence,toPlace:sequence.flatMap(e=>e.toPlace),
      affectedCells:sequence.flatMap(e=>e.affectedCells),...fields};
  }
  bridgeEdge(from,macro) {
    let cursor=from;
    const edges=[], firstSlot=macro.slot, block=this.terrain.describe(macro.material);
    const place=(m,pos,to,ms)=>{
      const motion=m.stage==='cap'?'jump':'walk';
      const next=this.edge(cursor,to,'place',motion,ms,{place:[pos],primitive:m.primitive,outlet:m.outlet,
        material:m.material,updates:new Map([[key(pos),block]]),stackSlot:firstSlot,hand:'block:'+firstSlot});
      if (!next) return false;
      if (m.stage==='cap') {
        next.stairJump=this.jumpWitness(this.terrainFor(next),cursor,to);
        if (!next.stairJump) return false;
      }
      cursor={...next,bridge:m};edges.push(cursor);
      return true;
    };
    if (macro.primitive==='StairBridge') {
      let cap=macro;
      if (macro.stage==='side') {
        if (!place(macro,macro.cells[0],macro.to,macro.cost+350)) return null;
        const after=this.stackView(cursor);
        after.bridgeSupply=after.bridgeSupply.filter(s=>s.slot===firstSlot);
        cap=stairCap(after,macro,cursor.remainingBlocks);
        if (!cap) return null;
      }
      if (!place(cap,cap.cells[0],cap.to,cap.cost+450)) return null;
    } else {
      const prep=scaffoldPrep(this.stackView(from).bridgeSupply.find(s=>s.slot===firstSlot));
      const stepMs=macro.cost-prep+235;
      for (const [i,pos] of macro.cells.entries()) {
        const step={...macro,from:stance(cursor),support:offset(pos,-macro.dx,0,-macro.dz),
          to:{...offset(pos,0,1,0),medium:'ground'},cells:macro.cells.slice(i)};
        if (!place(step,pos,step.to,stepMs+(i===0?prep:0))) return null;
      }
    }
    if (key(cursor)!==key(macro.outlet)) {
      const out=this.stableOutlet(cursor,macro.outlet);
      if (!out || out.occupied) return null;
      edges.push(out);
    }
    return this.finishMacro(from,edges,{bridge:edges[0].bridge,primitive:macro.primitive,outlet:macro.outlet});
  }
  *shoreEdges(from) {
    const t=this.terrainFor(from);
    const natural=material=>this.spec.mode!=='safe' || !material.endsWith('_planks');
    const stack=this.stackView(from).bridgeSupply.find(s=>natural(s.material)) ??
      (this.scaffold && natural(this.scaffold) && from.scaffoldRemaining?.get(null)>0
      ? {material:this.scaffold,slot:null} : null);
    if (!stack) return;
    for (const [dx,dz] of directions) {
      const pos=offset(cell(from),dx,0,dz);
      const quote=shoreFoothold(t,from,pos,centeredPose(from),{airSupply:this.airSupply,oxygenLevel:this.oxygenLevel,
        receiptMs:confirmationTail(this.placeConfirmTailMs,250),prepMs:scaffoldPrep(stack)});
      if (!quote || !this.allowed('place',pos)) continue;
      const placed=t.describe(stack.material);
      if (!placed.isSolidFloor || placed.maxY!==1) continue;
      const edge=this.edge(from,quote.to,'place','jump',quote.cost,{
        place:[pos],material:stack.material,foothold:{pos,support:quote.hit.support},outlet:quote.bank,
        primitive:'ShoreFoothold',updates:new Map([[key(pos),placed]]),stackSlot:stack.slot,hand:'block:'+stack.slot,
      });
      if (edge) yield edge;
    }
  }
  *construction(from,canOutlet=()=>true) {
    const view=this.stackView(from);
    if (this.spec.allowBridge!==false) {
      // A previously confirmed stair base can be resumed from its old support.
      // An externally opened exit still competes normally on time and cost.
      if (this.confirmedBase && stanceKey(from)===stanceKey(this.confirmedBase.from)) {
        const cap=stairCap(view,this.confirmedBase,from.remainingBlocks);
        if (cap && canOutlet(cap.outlet)) yield this.bridgeEdge(from,cap);
      }
      for (const b of bridgeCandidates(view,from,canOutlet,{cooperative:true})) yield b && this.bridgeEdge(from,b);
    }
    if (this.spec.allowPillar!==false) {
      const ascent=this.verticalAscentEdge(from);
      if (ascent) yield ascent;
    }
  }
  verticalAscentEdge(label) {
    if (this.spec.mode!=='wilderness' || this.spec.allowPillar===false) return null;
    const from=this.initial(label);
    if (from.medium!=='ground' || !Number.isInteger(from.y) || !(from.remainingBlocks>=1)) return null;
    const t=this.terrainFor(from), p=cell(from);
    const below=t.at({x:p.x,y:p.y-1,z:p.z});
    if (!below.loaded || below.fenced || !below.isSolidFloor || below.maxY!==1 ||
        below.isIce || below.isHazard || below.isWater) return null;
    const cur=t.at(p);
    if (!cur.loaded || cur.fenced || cur.isHazard || cur.isWater || cur.isPointedDripstone ||
        !(cur.isAir || cur.isReplaceable)) return null;
    const top={x:p.x,y:p.y+1,z:p.z,medium:'ground'};
    if (this.entities.occupies(p) || this.entities.occupies(top,p)) return null;
    if (!this.allowed('place',p,cur.isAir===true,{allowReplaceable:true,isTargetReplaceable:cur.isReplaceable===true})) return null;
    const wantHigher=this.goal?.wantHigherFor
      ? this.goal.wantHigherFor(from,t)
      : this.goal?.point
        ? this.goal.point.y>from.y+.5
        : (() => {
            const anchors=this.goal?.anchors?.(t);
            if (anchors?.length) {
              return anchors.some(a=>(a.minStandY??a.minY??a.y??Infinity)>from.y+.5);
            }
            return true;
          })();
    if (!wantHigher && !directions.some(([dx,dz])=>{
      const nx=p.x+dx, nz=p.z+dz;
      const b1=t.at({x:nx,y:p.y+1,z:nz}), b0=t.at({x:nx,y:p.y,z:nz});
      if (!b1.loaded || b1.fenced || b1.shapes.length>0) return true;
      if (!b0.loaded || b0.fenced || b0.maxY>1.25) return true;
      const highSurf=t.surfaceAt({x:nx,y:p.y+2,z:nz});
      return highSurf!==null && highSurf>p.y+1.25;
    })) return null;
    const above1=t.at({x:p.x,y:p.y+1,z:p.z});
    if (!above1.loaded) { this.denied('unloaded',{x:p.x,y:p.y+1,z:p.z},from); return null; }
    if (above1.fenced) { this.denied('write_fence',{x:p.x,y:p.y+1,z:p.z}); return null; }
    if (above1.isWater || above1.isHazard || above1.isPointedDripstone) return null;
    const above2={x:p.x,y:p.y+2,z:p.z}, b2=t.at(above2);
    if (!b2.loaded) { this.denied('unloaded',above2,from); return null; }
    if (b2.fenced) { this.denied('write_fence',above2); return null; }
    const bodyHits=t.obstacles(t.bodyBox(p,p.y+1.05));
    if (bodyHits.some(h=>h.pos.y!==above2.y)) return null;
    const view=this.stackView(from), candidates=view.bridgeSupply;
    const fallback=this.scaffold && from.scaffoldRemaining?.has(null)
      ? [{material:this.scaffold,slot:null,count:from.scaffoldRemaining.get(null),held:from.hand==='block:null'}]
      : [];
    const stacks=[...candidates,...fallback].filter(s=>s.count>=1);
    if (!stacks.length) {
      const canClimbSomewhere=wantHigher || directions.some(([dx,dz])=>{
        const y=t.surfaceAt({x:p.x+dx,y:p.y+1,z:p.z+dz});
        return y!==null && y>p.y+.5 && y<=p.y+2;
      });
      if (canClimbSomewhere) this.denied('missing_scaffold',top);
      return null;
    }
    const stack=stacks.find(s=>s.held)??stacks.find(s=>s.slot>=36)??stacks[0];
    const block=t.describe(stack.material);
    if (!block.isSolidFloor || block.maxY!==1 || block.isIce || block.isHazard || block.isWater) return null;
    const placeTail=Math.min(400,confirmationTail(this.placeConfirmTailMs,250));
    const prep=scaffoldPrep(stack);
    const overheadClear=!b2.isWater && !b2.isHazard && !b2.isPointedDripstone && !bodyHits.length;
    if (overheadClear) {
      return this.edge(from,top,'place','settle',350+placeTail+prep,{
        place:[p],primitive:'PillarUp',material:stack.material,
        updates:new Map([[key(p),block]]),stackSlot:stack.slot,hand:'block:'+stack.slot,
      });
    }
    if (from.remainingBreak<1) { this.denied('edit_budget',above2); return null; }
    if (from.changes?.has(key(above2))) return null;
    if (!breakable(b2)) { this.denied('no_path',above2); return null; }
    if (!this.allowed('dig',above2)) return null;
    const quote=this.digPrice(t,from,above2,b2,from.remainingTools,from.hand);
    if (!quote || quote.reason) {
      this.denied(quote?.reason==='too_slow'?'unsafe_edit':'needs_tool',above2);
      return null;
    }
    const digTail=confirmationTail(this.digConfirmTailMs,180);
    const admitted=admitDigWithQuote({
      terrain:t,
      pose:{...centeredPose(from),onGround:true,airSupply:this.airSupply,oxygenLevel:this.oxygenLevel},
      targetPos:above2,
      rawBlock:b2,
      toolContext:null,
      mockedCostMs:quote.price,
      worldProfile:this.worldProfile,
      dimension:this.dimension,
      allowWater:false,
      requireAirPocket:true,
      corridorCells:[from,top],
      receiptTailMs:digTail,
      airSupply:this.airSupply,
      oxygenLevel:this.oxygenLevel,
    });
    if (!admitted.ok) {
      if (admitted.reason!=='no_pose') this.denied(admitted.reason,above2);
      return null;
    }
    const air=this._airBlock??t.describe('air');
    const digTools=quote.item?new Map([[key(above2),quote.item.name]]):undefined;
    return this.edge(from,top,'place','settle',350+placeTail+prep+quote.price+digTail+100,{
      dig:[above2],place:[p],primitive:'DigAndPillar',material:stack.material,
      updates:new Map([[key(above2),air],[key(p),block]]),stackSlot:stack.slot,hand:'block:'+stack.slot,
      tools:quote.tools,digTools,
    });
  }
}

function elevationOrLevel(t,from,to,drop) {
  return from.y===to.y?groundCorridor(t,stanceCenter(from),stanceCenter(to)):
    elevationCorridor(t,from,to,undefined,drop);
}
