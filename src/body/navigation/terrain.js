import minecraftData from 'minecraft-data';
import { Vec3 } from 'vec3';
import { TARGET_MC_VERSION } from '../../contracts/index.js';
import { DEFAULT_MIN_Y, DEFAULT_WORLD_HEIGHT } from '../world-query/sphere-aabb.js';
import {
  decodeBlockProperties,
  faceCoversUnitSquare,
  getLoadedColumn,
  readColumnStateId,
} from '../world-query/section-index.js';

export const cell = p => ({ x:Math.floor(p.x), y:Math.floor(p.y), z:Math.floor(p.z) });
export const key = p => `${p.x},${p.y},${p.z}`;
export const offset = (p,x,y,z) => ({ x:p.x+x,y:p.y+y,z:p.z+z });
export const distance = (a,b) => Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
export const CLIMBABLE_BLOCKS = Object.freeze(new Set([
  'ladder', 'vine',
  'weeping_vines', 'weeping_vines_plant',
  'twisting_vines', 'twisting_vines_plant',
  'cave_vines', 'cave_vines_plant',
  'scaffolding',
]));
export const isClimbableName = name => CLIMBABLE_BLOCKS.has(name);
const cube = [[0,0,0,1,1,1]], eps = 1e-7;
const unloaded = Object.freeze({ loaded:false, fenced:false, shapes:[], isSolidFloor:false, isReplaceable:false });
const fenced = Object.freeze({
  loaded:true, fenced:true, solid:true, name:'__fenced__', stateId:null,
  properties:Object.freeze({}), shapes:Object.freeze([Object.freeze([0,0,0,1,1,1])]),
  minY:0, maxY:1, isFullBlock:true, isSolidFloor:false, isAir:false, isReplaceable:false,
  isWater:false, isWaterVolume:false, isWaterlogged:false, isLava:false,
  isHazard:false, isPointedDripstone:false, isIce:false, isFalling:false,
  diggable:false, hardness:null, harvestTools:undefined,
  isClimbable:false, isWoodenDoorLike:false,
  isFoliageObstacle:false, isSoftCover:false,
});
const axes = ['x','y','z'];
const sides = [[1,0],[-1,0],[0,1],[0,-1]];
const wood = /^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|bamboo|crimson|warped)_(door|trapdoor|fence_gate)$/;
const air = /^(air|cave_air|void_air)$/;
const REPLACEABLE_BLOCKS = Object.freeze(new Set([
  'air', 'cave_air', 'void_air',
  'water', 'flowing_water', 'lava', 'flowing_lava', 'bubble_column',
  'fire', 'soul_fire',
  'grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush',
  'seagrass', 'tall_seagrass', 'kelp', 'kelp_plant',
  'vine', 'glow_lichen',
  'hanging_roots', 'crimson_roots', 'warped_roots', 'nether_sprouts',
  'structure_void',
]));
const SUPPORT_DIR_NORMALS = Object.freeze({
  down: [0, -1, 0],
  up: [0, 1, 0],
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
});
const registryStates = new WeakMap();

function parseSupportNormal(normal) {
  if (typeof normal === 'string') return SUPPORT_DIR_NORMALS[normal] ?? null;
  if (Array.isArray(normal) && normal.length === 3) {
    const vec = [normal[0], normal[1], normal[2]];
    if (!vec.every(Number.isSafeInteger)) return null;
    return Math.abs(vec[0]) + Math.abs(vec[1]) + Math.abs(vec[2]) === 1 ? vec : null;
  }
  if (!normal || typeof normal !== 'object') return null;
  const vec = [normal.x, normal.y, normal.z];
  if (!vec.every(Number.isSafeInteger)) return null;
  return Math.abs(vec[0]) + Math.abs(vec[1]) + Math.abs(vec[2]) === 1 ? vec : null;
}

export function hasCollisionOcclusion(view, from, dir) {
  if (!view || !from) return true;
  const vec = parseSupportNormal(dir);
  if (!vec) return true;
  const to = offset(cell(from), vec[0], vec[1], vec[2]);
  const b = view.at(to);
  if (!b.loaded || b.fenced) return true;
  if (!b.shapes?.length) return false;
  const axis = vec[0] !== 0 ? 0 : vec[1] !== 0 ? 1 : 2;
  return faceCoversUnitSquare(b.shapes, axis, -vec[axis]);
}

/**
 * Checks whether the face `normal` of a classified terrain cell provides a
 * sturdy full-face support suitable for torches and fragile attachments in 1.20.1.
 */
export function hasSturdySupport(cellDesc, normal) {
  const vec = parseSupportNormal(normal);
  if (!vec || !cellDesc || !cellDesc.loaded || cellDesc.fenced) return false;
  if (cellDesc.isAir || cellDesc.isWaterVolume || cellDesc.isLava || cellDesc.isReplaceable || cellDesc.isPointedDripstone) {
    return false;
  }
  const name = cellDesc.name ?? '';
  if (
    !Array.isArray(cellDesc.shapes) || !cellDesc.shapes.length ||
    cellDesc.isFoliageObstacle || name.endsWith('_leaves') ||
    cellDesc.isIce ||
    name === 'glass' || name === 'tinted_glass' || name.endsWith('_stained_glass') || name.endsWith('_pane') ||
    name === 'snow' || name.endsWith('_carpet') || name.includes('torch') ||
    name.endsWith('_fence') || name.endsWith('_fence_gate') || name.endsWith('_wall') ||
    name === 'iron_bars' || name === 'chain' || name === 'scaffolding' ||
    name === 'cactus' || name === 'powder_snow' || name === 'sweet_berry_bush' || name.endsWith('campfire') ||
    name === 'chest' || name === 'trapped_chest' || name === 'ender_chest'
  ) {
    return false;
  }
  if (cellDesc.isFullBlock) return true;
  const axis = vec[0] !== 0 ? 0 : vec[1] !== 0 ? 1 : 2;
  return faceCoversUnitSquare(cellDesc.shapes, axis, vec[axis]);
}

export const blockProperties = decodeBlockProperties;

function stateFor(def,properties) {
  let n=0;
  for (const {name,type,num_values,values} of def.states ?? []) {
    const value=properties[name];
    const digit=type==='bool' ? Number(!(value===true || value==='true')) :
      values ? values.indexOf(String(value)) : Number(value);
    if (!Number.isInteger(digit) || digit<0 || digit>=num_values) return null;
    n=n*num_values+digit;
  }
  return def.minStateId+n;
}

export function intersects(a,b) {
  return [0,1,2].every(i => a[i]<b[i+3]-eps && a[i+3]>b[i]+eps);
}

export function entityBox(p,width=.6,height=1.8) {
  return [p.x-width/2,p.y,p.z-width/2,p.x+width/2,p.y+height,p.z+width/2];
}
// Java 1.20.1 expands both ends of every axis, including below the feet.
function pickupBoxes(feet,item,width,height) {
  const player=entityBox(feet,width,height);
  return [[player[0]-1,player[1]-.5,player[2]-1,player[3]+1,player[4]+.5,player[5]+1],entityBox(item,.25,.25)];
}
export const withinPickupBox=(feet,item,width,height)=>intersects(...pickupBoxes(feet,item,width,height));
export function pickupOffset(feet,item,width,height) {
  const [a,b]=pickupBoxes(feet,item,width,height);
  return [0,1,2].map(i=>Math.max(0,b[i]-a[i+3])-Math.max(0,a[i]-b[i+3]));
}
export const pickupGap=(feet,item,width,height)=>Math.hypot(...pickupOffset(feet,item,width,height));
// The envelope narrows linearly from the eye box to one click point. A
// shared t interval across all axes catches obstacles missed by corner rays.
function rayHits(a,b,box,pad) {
  let near=0, far=1;
  for (const [i,k] of axes.entries()) {
    const p=pad?.[k]??0;
    for (const [v,w] of [[a[k]+p-box[i],b[k]-box[i]], [box[i+3]-a[k]+p,box[i+3]-b[k]]]) {
      if (v<=0 && w<=0) return false;
      if (v<=0) near=Math.max(near,v/(v-w));
      else if (w<=0) far=Math.min(far,v/(v-w));
      if (far<=near+eps) return false;
    }
  }
  return true;
}

export class TerrainView {
  constructor(source,mcData=minecraftData(TARGET_MC_VERSION),opts={}) {
    if (mcData && !mcData.blocksByStateId && typeof mcData.isCellUncertain==='function') {
      opts=mcData;
      mcData=minecraftData(TARGET_MC_VERSION);
    }
    this.source=source; this.data=mcData; this.named=new Map();
    this.isCellUncertain=opts?.isCellUncertain ?? source?.isCellUncertain ?? null;
    this.isNavBlockedFn=opts?.isNavBlocked ?? source?.isNavBlocked ?? null;
    this.isWriteFencedFn=opts?.isWriteFenced ?? source?.isWriteFenced ?? null;
    if (!registryStates.has(mcData)) registryStates.set(mcData,new Map());
    this.states=registryStates.get(mcData);
  }
  state(def,id) {
    let value=this.states.get(id);
    if (!value) {
      const table=this.data.blockCollisionShapes, ids=table.blocks[def.name];
      const shapes=table.shapes[Array.isArray(ids) ? ids[id-def.minStateId] : ids] ?? cube;
      value=this.classify(def.name,id,blockProperties(def,id),shapes,def);
      this.states.set(id,value);
    }
    return value;
  }
  describeFenced() { return fenced; }
  isNavBlocked(pos) {
    if (!pos) return false;
    const fn=this.isNavBlockedFn ?? this.isCellUncertain;
    if (!fn) return false;
    const x=Math.floor(pos.x), y=Math.floor(pos.y), z=Math.floor(pos.z);
    return Boolean(fn(`${x},${y},${z}`,{x,y,z}));
  }
  isWriteFenced(pos) {
    if (!pos) return false;
    const fn=this.isWriteFencedFn ?? this.isCellUncertain;
    if (!fn) return false;
    const x=Math.floor(pos.x), y=Math.floor(pos.y), z=Math.floor(pos.z);
    return Boolean(fn(`${x},${y},${z}`,{x,y,z}));
  }
  fenced(pos) {
    return this.isWriteFenced(pos) || this.isNavBlocked(pos);
  }
  hasCollisionOcclusion(from,dir) {
    return hasCollisionOcclusion(this,from,dir);
  }
  withFenceOverrides({ isNavBlockedKey, isWriteFencedKey }={}) {
    const view=Object.create(this);
    if (isNavBlockedKey) {
      view.isNavBlocked=p=>{
        if (!p) return false;
        const c=cell(p);
        return isNavBlockedKey(key(c),c);
      };
      view.at=(p,colHint=null)=>{
        const x=Math.floor(p.x), y=Math.floor(p.y), z=Math.floor(p.z);
        if (isNavBlockedKey(`${x},${y},${z}`,{x,y,z})) return this.describeFenced();
        return typeof this._atKnown==='function' ? this._atKnown(x,y,z,colHint) : this.at(p,colHint);
      };
    }
    if (isWriteFencedKey) {
      view.isWriteFenced=p=>{
        if (!p) return false;
        const c=cell(p);
        return isWriteFencedKey(key(c),c);
      };
    }
    view.fenced=p=>view.isWriteFenced(p) || view.isNavBlocked(p);
    return view;
  }
  withoutWriteFences(excludedKeys) {
    if (!excludedKeys) return this;
    const owk=typeof excludedKeys==='string' ? excludedKeys : null;
    return this.withFenceOverrides({
      isWriteFencedKey: owk
        ? (k,c)=>k===owk ? false : Boolean(this.isWriteFenced?.(c))
        : (k,c)=>excludedKeys.has(k) ? false : Boolean(this.isWriteFenced?.(c)),
    });
  }
  describe(block) {
    if (block==null) return unloaded;
    if (block.fenced===true) return fenced;
    if (typeof block==='string') {
      if (!this.named.has(block)) this.named.set(block,this.describe({name:block}));
      return this.named.get(block);
    }
    const name=block.name ?? block.rawName ?? block.state ?? this.data.blocksByStateId[block.stateId]?.name;
    if (!name) return unloaded;
    const def=this.data.blocksByName[name];
    let id=block.stateId;
    // Actual Mineflayer blocks already carry the canonical registry state.
    // Position, world identity and inferred authorization never enter this cache.
    if (def && Number.isInteger(id) && id>=def.minStateId && id<=def.maxStateId && !block.properties) {
      const table=this.data.blockCollisionShapes, ids=table.blocks[name];
      const shapes=table.shapes[Array.isArray(ids) ? ids[id-def.minStateId] : ids];
      if (!block.shapes || block.shapes===shapes) return this.state(def,id);
    }
    const supplied=block.properties ?? block.getProperties?.();
    if (def && !(id>=def.minStateId && id<=def.maxStateId)) id=def.defaultState;
    let properties=def ? blockProperties(def,id) : {};
    if (supplied) {
      Object.assign(properties,supplied);
      if (def) {
        const resolvedId=stateFor(def,properties);
        if (resolvedId!=null) { id=resolvedId; properties=blockProperties(def,id); }
      }
    }
    if (def && id!=null && !block.shapes) return this.state(def,id);
    const table=this.data.blockCollisionShapes, ids=table.blocks[name];
    const shapes=block.shapes ?? table.shapes[Array.isArray(ids) ? ids[id-def.minStateId] : ids] ??
      (block.boundingBox==='empty' || /^(flowing_water|flowing_lava)$/.test(name) ? [] : cube);
    return this.classify(name,id,properties,shapes,def);
  }
  classify(name,id,properties,rawShapes,def) {
    const shapes=Object.freeze(rawShapes.map(s=>Object.freeze([...s])));
    const maxY=shapes.reduce((h,s)=>Math.max(h,s[4]),0);
    const isLava=/^(flowing_)?lava$/.test(name);
    const isWaterVolume=/^(flowing_)?water$|^(bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/.test(name) && !shapes.length;
    const isWaterlogged=properties.waterlogged===true;
    const isHazard=isLava || /^(fire|soul_fire|magma_block|cactus|sweet_berry_bush|powder_snow)$/.test(name) ||
      (name.endsWith('campfire') && properties.lit!==false);
    const isWoodenDoorLike=wood.test(name);
    const isFullBlock=shapes.length===1 && shapes[0].every((v,i)=>v===cube[0][i]);
    // A narrow upright panel or a 1.5-high wall is not a landing surface.
    const isPointedDripstone=name==='pointed_dripstone';
    const isSolidFloor=!isHazard && !isPointedDripstone && maxY>0 && maxY<=1 && shapes.some(s=>s[4]===maxY &&
      s[0]<=.5 && s[3]>=.5 && s[2]<=.5 && s[5]>=.5) && !name.endsWith('_fence_gate');
    const isReplaceable = REPLACEABLE_BLOCKS.has(name) ||
      (name==='snow' && (properties.layers==null || Number(properties.layers)<=1));
    return Object.freeze({ loaded:true,fenced:false,name,stateId:id,properties:Object.freeze(properties),shapes,minY:shapes.length?Math.min(...shapes.map(s=>s[1])):0,
      maxY,isFullBlock,isSolidFloor,isAir:air.test(name),isReplaceable,isWater:isWaterVolume || isWaterlogged,isWaterVolume,isWaterlogged,
      isLava,isHazard,isPointedDripstone,isIce:/^(ice|packed_ice|blue_ice|frosted_ice)$/.test(name),
      isFalling:/^(sand|red_sand|gravel|suspicious_(sand|gravel)|.*concrete_powder|.*anvil|dragon_egg)$/.test(name),
      diggable:def?.diggable===true,hardness:def?.hardness??null,
      harvestTools:def?.harvestTools && Object.freeze(Object.keys(def.harvestTools).map(Number)),
      isClimbable:isClimbableName(name),
      isWoodenDoorLike,isFoliageObstacle:name.endsWith('_leaves'),isSoftCover:
        /^(grass|tall_grass|fern|large_fern|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|.*_tulip)$/.test(name) ||
        (name==='snow' && properties.layers===1) });
  }
  _getWorld() {
    const src=this.source;
    if (!src || Object.hasOwn(src,'rawBlock') || src.cells instanceof Map || src.session?.bot?.cells instanceof Map) return null;
    const world=src.world ?? src.session?.bot?.world ??
      ((typeof src.getLoadedColumn==='function' || typeof src.getColumn==='function') ? src : null);
    if (!world || !this.data?.blocksByStateId) return null;
    if (typeof world.getLoadedColumn!=='function' && typeof world.async?.getLoadedColumn!=='function' && typeof world.getColumn!=='function' && !world.columns) return null;
    return world;
  }
  _atKnown(x,y,z,colHint=null) {
    const world=this._getWorld();
    if (world) {
      const minY=this.source?.game?.minY ?? this.source?.session?.bot?.game?.minY ?? DEFAULT_MIN_Y;
      const height=this.source?.game?.height ?? this.source?.session?.bot?.game?.height ?? DEFAULT_WORLD_HEIGHT;
      const stateId=readColumnStateId(world,x,y,z,minY,height,colHint);
      if (stateId===null) return unloaded;
      if (stateId!==undefined) {
        const cached=this.states.get(stateId);
        if (cached) return cached;
        const def=this.data.blocksByStateId[stateId];
        return def ? this.state(def,stateId) : unloaded;
      }
    }
    const p=new Vec3(x,y,z);
    return this.describe(this.source.rawBlock ? this.source.rawBlock(p) : this.source.blockAt(p,false));
  }
  at(pos,colHint=null) {
    const x=Math.floor(pos.x), y=Math.floor(pos.y), z=Math.floor(pos.z);
    if (this.isNavBlocked({x,y,z})) return fenced;
    return this._atKnown(x,y,z,colHint);
  }
  // A search snapshot is disposable. Lookahead and execution always start with fresh reads.
  cached() {
    const cache=new Map(), columns=new Set(), loadedColumns=new Set(), unloadedColumns=new Set(), view=Object.create(this);
    const colHint={ cx:null, cz:null, col:null };
    view.at=p=>{
      const x=Math.floor(p.x), y=Math.floor(p.y), z=Math.floor(p.z);
      const k=`${x},${y},${z}`;
      let v=cache.get(k);
      if (v===undefined) {
        v=this.at({x,y,z},colHint);
        cache.set(k,v);
        const cx=x>>4, cz=z>>4, ck=`${cx},${cz}`;
        columns.add(ck);
        if (v.loaded) {
          loadedColumns.add(ck);
          unloadedColumns.delete(ck);
        } else {
          const world=this._getWorld();
          if (!world || !getLoadedColumn(world,cx,cz)) {
            if (!loadedColumns.has(ck)) unloadedColumns.add(ck);
          }
        }
      }
      return v;
    };
    view.loadedColumns=loadedColumns;
    view.unloadedColumns=unloadedColumns;
    view.hasRead=p=>cache.has(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`);
    view.hasReadColumn=p=>columns.has(`${Math.floor(p.x)>>4},${Math.floor(p.z)>>4}`);
    return view;
  }
  withChanges(changes) {
    if (!changes?.size) return this;
    const view=Object.create(this);
    view.at=p=>changes.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? this.at(p);
    return view;
  }
  // Cells contributing a collision to an axis-aligned swept player box.
  obstacles(box) {
    const hits=[];
    const x0=Math.floor(box[0]+eps), x1=box[3]-eps;
    const z0=Math.floor(box[2]+eps), z1=box[5]-eps;
    const y0=Math.floor(box[1]+eps)-1, y1=box[4]-eps;
    const b0=box[0], b1=box[1], b2=box[2], b3=box[3], b4=box[4], b5=box[5];
    for (let x=x0;x<x1;x++)
      for (let z=z0;z<z1;z++)
        for (let y=y0;y<y1;y++) {
          const pos={x,y,z}, b=this.at(pos);
          if (b.loaded && !b.fenced && b.name==='scaffolding') continue;
          const boxes=!b.loaded || b.fenced || b.isHazard ? cube : b.shapes;
          for (let i=0;i<boxes.length;i++) {
            const s=boxes[i];
            if (b0<x+s[3]-eps && b3>x+s[0]+eps &&
              b1<y+s[4]-eps && b4>y+s[1]+eps && b2<z+s[5]-eps && b5>z+s[2]+eps) {
              hits.push({pos,b});
              break;
            }
          }
        }
    return hits;
  }
  bodyBox(p,surfaceY=p.y) {
    return this.bodyBoxAt(offset(p,.5,surfaceY-p.y,.5));
  }
  bodyBoxAt(p,width=.6,height=1.8,pad={x:0,y:0,z:0}) {
    return [p.x-width/2-pad.x,p.y,p.z-width/2-pad.z,p.x+width/2+pad.x,p.y+height+pad.y,p.z+width/2+pad.z];
  }
  hasBodyClearance(pos,surfaceY=pos.y) { return !this.obstacles(this.bodyBox(pos,surfaceY)).length; }
  surfaceAt(pos) {
    const p=cell(pos);
    for (const y of [p.y,p.y-1]) {
      const b=this.at({...p,y}), h=y+b.maxY;
      if (b.isSolidFloor && Math.floor(h+eps)===p.y && this.hasBodyClearance(p,h)) return h;
    }
    return null;
  }
  transitionBoxes(from,to) {
    const h=Math.max(from.y,to.y), a=this.bodyBox(from,h), b=this.bodyBox(to,h);
    const span=a.map((v,i)=>(i<3?Math.min:Math.max)(v,b[i]));
    const low=from.y<to.y ? from : to, vertical=this.bodyBox(low);
    vertical[4]=h+1.8;
    return [span,vertical];
  }
  canStepBetween(from,to,{jump=true,maxDropDown=3}={}) {
    const dy=to.y-from.y;
    return dy<=(jump?1.25:.6)+eps && dy>=-maxDropDown &&
      this.transitionBoxes(from,to).every(box=>!this.obstacles(box).length);
  }
  waterSurface(p) {
    const c=cell(p), b=this.at(c);
    if (!b.isWater) return null;
    const level=Number(b.properties.level??0);
    return c.y+(this.at(offset(c,0,1,0)).isWater?1:(8-(level>=8?0:level))/9);
  }
  // An open, still source cell. Check the local flow gradient, including a
  // drop into a lower water neighbour. Waterlogged shapes and bubble columns
  // are not landing media even if their fluid level happens to be zero.
  stillWater(pos) {
    const p=cell(pos), b=this.at(p);
    if (!b.isWaterVolume || b.name!=='water' || b.properties.level!==0) return false;
    return sides.every(([x,z])=>{
      const q=offset(p,x,0,z), n=this.at(q);
      if (!n.loaded || n.fenced || n.isHazard || n.isPointedDripstone) return false;
      if (n.isWater) return n.isWaterVolume && n.name==='water' && n.properties.level===0;
      const below=this.at(offset(q,0,-1,0));
      return below.loaded && !below.isHazard && !below.isPointedDripstone && !below.isWater;
    });
  }
  breathable(p) {
    const b=this.at(p), surface=this.waterSurface(p);
    return b.loaded && !b.fenced && !b.isHazard && !b.isFullBlock && (surface===null || p.y>=surface);
  }
  clearRay(a,b,pad) {
    if (![a?.x,a?.y,a?.z,b?.x,b?.y,b?.z].every(Number.isFinite)) return false;
    // Interaction rays are short (<=4.5). Include protrusions from the voxel below.
    if (distance(a,b)<=4.5) {
      const lo=k=>Math.floor(Math.min(a[k]-(pad?.[k]??0),b[k]));
      const hi=k=>Math.floor(Math.max(a[k]+(pad?.[k]??0),b[k]));
      for (let x=lo('x');x<=hi('x');x++)
        for (let z=lo('z');z<=hi('z');z++)
          for (let y=lo('y')-1;y<=hi('y');y++) {
            const v=this.at({x,y,z});
            if ((v.loaded?v.shapes:cube).some(s=>rayHits(a,b,s.map((n,i)=>n+[x,y,z][i%3]),pad))) return false;
          }
      return true;
    }
    const padRadius=v=>Number.isFinite(v)&&v>0?Math.ceil(v):0;
    const rx=padRadius(pad?.x), ry=padRadius(pad?.y), rz=padRadius(pad?.z);
    const seen=new Set();
    const hitVoxel=(vx,vy,vz)=>{
      const k=`${vx},${vy},${vz}`;
      if (seen.has(k)) return false;
      seen.add(k);
      const v=this.at({x:vx,y:vy,z:vz});
      return (v.loaded?v.shapes:cube).some(s=>rayHits(a,b,s.map((n,i)=>n+[vx,vy,vz][i%3]),pad));
    };
    const visit=(cx,cy,cz)=>{
      if (!rx && !ry && !rz) return !(hitVoxel(cx,cy,cz) || hitVoxel(cx,cy-1,cz));
      for (let dx=-rx;dx<=rx;dx++)
        for (let dz=-rz;dz<=rz;dz++)
          for (let dy=-ry-1;dy<=ry;dy++)
            if (hitVoxel(cx+dx,cy+dy,cz+dz)) return false;
      return true;
    };
    let x=Math.floor(a.x), y=Math.floor(a.y), z=Math.floor(a.z);
    const endX=Math.floor(b.x), endY=Math.floor(b.y), endZ=Math.floor(b.z);
    const dx=b.x-a.x, dy=b.y-a.y, dz=b.z-a.z;
    const initAxis=(start,cur,end,delta)=>{
      if (delta===0 || cur===end) return {step:0,tMax:Infinity,tDelta:Infinity};
      if (delta>0) return {step:1,tMax:(cur+1-start)/delta,tDelta:1/delta};
      return {step:-1,tMax:(start-cur)/-delta,tDelta:1/-delta};
    };
    const ax=initAxis(a.x,x,endX,dx), ay=initAxis(a.y,y,endY,dy), az=initAxis(a.z,z,endZ,dz);
    let tMaxX=ax.tMax, tMaxY=ay.tMax, tMaxZ=az.tMax;
    const maxSteps=Math.abs(endX-x)+Math.abs(endY-y)+Math.abs(endZ-z)+4;
    for (let step=0;step<=maxSteps;step++) {
      if (!visit(x,y,z)) return false;
      if (x===endX && y===endY && z===endZ) break;
      if (tMaxX<=tMaxY && tMaxX<=tMaxZ) {
        if (!Number.isFinite(tMaxX)) break;
        x+=ax.step;
        tMaxX=x===endX?Infinity:(ax.step>0?(x+1-a.x)/dx:(a.x-x)/-dx);
      } else if (tMaxY<=tMaxZ) {
        if (!Number.isFinite(tMaxY)) break;
        y+=ay.step;
        tMaxY=y===endY?Infinity:(ay.step>0?(y+1-a.y)/dy:(a.y-y)/-dy);
      } else {
        if (!Number.isFinite(tMaxZ)) break;
        z+=az.step;
        tMaxZ=z===endZ?Infinity:(az.step>0?(z+1-a.z)/dz:(a.z-z)/-dz);
      }
    }
    return true;
  }
}
