import minecraftData from 'minecraft-data';
import { Vec3 } from 'vec3';
import {
  AIR_BLOCKS,
  FIRE_BLOCKS,
  FLUID_VOLUME_BLOCKS,
  TARGET_MC_VERSION,
  isAirBlockName,
  isFallingBlockName,
  isLavaBlockName,
  isWaterBlockName,
  isWaterloggedState,
} from '../../contracts/index.js';
import { DEFAULT_MIN_Y, DEFAULT_WORLD_HEIGHT } from '../world-query/sphere-aabb.js';
import {
  decodeBlockProperties,
  faceCoversUnitSquare,
  getLoadedColumn,
  readColumnStateId,
} from '../world-query/section-index.js';

export const cell = (p: any) => ({ x:Math.floor(p.x), y:Math.floor(p.y), z:Math.floor(p.z) });
export const key = (p: any) => `${p.x},${p.y},${p.z}`;
export const offset = (p: any,x: any,y: any,z: any) => ({ x:p.x+x,y:p.y+y,z:p.z+z });
export const distance = (a: any,b: any) => Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
export const CLIMBABLE_BLOCKS = Object.freeze(new Set([
  'ladder', 'vine',
  'weeping_vines', 'weeping_vines_plant',
  'twisting_vines', 'twisting_vines_plant',
  'cave_vines', 'cave_vines_plant',
  'scaffolding',
]));
export const isClimbableName = (name: any) => CLIMBABLE_BLOCKS.has(name);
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
const REPLACEABLE_BLOCKS = Object.freeze(new Set([
  ...AIR_BLOCKS,
  ...FLUID_VOLUME_BLOCKS,
  ...FIRE_BLOCKS,
  'grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush',
  'vine', 'glow_lichen',
  'hanging_roots', 'crimson_roots', 'warped_roots', 'nether_sprouts',
  'structure_void',
]));
export const HARMLESS_REPLACEABLE_PLANTS = Object.freeze(new Set([
  'grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush',
  'glow_lichen', 'hanging_roots', 'crimson_roots', 'warped_roots', 'nether_sprouts',
]));
export const isHarmlessReplaceablePlant = (name: any) => typeof name === 'string' && HARMLESS_REPLACEABLE_PLANTS.has(name);
const SUPPORT_DIR_NORMALS: Record<string, number[]> = Object.freeze({
  down: [0, -1, 0],
  up: [0, 1, 0],
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
});
const registryStates = new WeakMap();

export const SC_BIT_LOADED = 1;
export const SC_BIT_AIR = 2;
export const SC_BIT_SOLID_FLOOR = 4;
export const SC_BIT_FULL_BLOCK = 8;
export const SC_BIT_WATER = 16;
export const SC_BIT_HAZARD = 32;
export const SC_BIT_PASSABLE = 64;
export const SC_BIT_CACHED = 128;

const SC_CHUNK_OFFSET = 2097152; // 2^21 -> covers cx, cz in [-2097152, 2097151] (> MC +-1,875,000)
const SC_CHUNK_SPAN = 4194304;   // 2^22
const SC_SECY_OFFSET = 256;      // 2^8  -> covers secY in [-256, 255] (y in [-4096, 4095])
const SC_SECY_SPAN = 512;        // 2^9  -> max key = 2^53 - 1 = Number.MAX_SAFE_INTEGER

export function subchunkKey(cx: number, secY: number, cz: number): number | string {
  const ux = cx + SC_CHUNK_OFFSET;
  const uz = cz + SC_CHUNK_OFFSET;
  const uy = secY + SC_SECY_OFFSET;
  if (
    ux >= 0 && ux < SC_CHUNK_SPAN &&
    uz >= 0 && uz < SC_CHUNK_SPAN &&
    uy >= 0 && uy < SC_SECY_SPAN
  ) {
    return (uy * SC_CHUNK_SPAN + ux) * SC_CHUNK_SPAN + uz;
  }
  return `${cx},${secY},${cz}`;
}

export interface ChangesAabb {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

export function computeChangesAabb(changes: Map<string, any>): ChangesAabb | null {
  if (!changes?.size) return null;
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  for (const k of changes.keys()) {
    const first = k.indexOf(','), last = k.lastIndexOf(',');
    if (first <= 0 || last <= first) return null;
    const x = Number(k.slice(0, first));
    const y = Number(k.slice(first + 1, last));
    const z = Number(k.slice(last + 1));
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  return minX <= maxX ? { minX, maxX, minY, maxY, minZ, maxZ } : null;
}

export function extendChangesAabb(prev: ChangesAabb | null | undefined, x: number, y: number, z: number): ChangesAabb {
  if (!prev) return { minX: x, maxX: x, minY: y, maxY: y, minZ: z, maxZ: z };
  return {
    minX: x < prev.minX ? x : prev.minX,
    maxX: x > prev.maxX ? x : prev.maxX,
    minY: y < prev.minY ? y : prev.minY,
    maxY: y > prev.maxY ? y : prev.maxY,
    minZ: z < prev.minZ ? z : prev.minZ,
    maxZ: z > prev.maxZ ? z : prev.maxZ,
  };
}

export interface SectionIndexLike {
  rev: number;
  clearEpoch: number;
  getColumnRev(cx: number, cz: number): number;
  ensureColumnRev?(cx: number, cz: number): number;
  getSubchunkRev?(cx: number, secY: number, cz: number): number;
  ensureSubchunkRev?(cx: number, secY: number, cz: number): number;
}

export interface SubchunkEntry {
  cx: number;
  secY: number;
  cz: number;
  rev: number;
  descs: unknown[];
  flags: Uint8Array;
}

function computeSubchunkFlags(v: Record<string, unknown> | null | undefined): number {
  if (!v) return SC_BIT_CACHED;
  let f = SC_BIT_CACHED;
  if (v.loaded) f |= SC_BIT_LOADED;
  if (v.isAir) f |= SC_BIT_AIR;
  if (v.isSolidFloor) f |= SC_BIT_SOLID_FLOOR;
  if (v.isFullBlock) f |= SC_BIT_FULL_BLOCK;
  if (v.isWater || v.isWaterVolume) f |= SC_BIT_WATER;
  if (v.isHazard) f |= SC_BIT_HAZARD;
  const shapes = Array.isArray(v.shapes) ? v.shapes : null;
  if (v.loaded && !v.fenced && !v.isHazard && (!shapes?.length || v.isAir || v.isReplaceable)) {
    f |= SC_BIT_PASSABLE;
  }
  return f;
}

export class SubchunkCache {
  maxSubchunks: number;
  entries: Map<number | string, SubchunkEntry>;
  hits: number;
  misses: number;

  constructor(maxSubchunks = 512) {
    this.maxSubchunks = maxSubchunks;
    this.entries = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  getOrCreate(cx: number, secY: number, cz: number, currentRev: number, sk: number | string = subchunkKey(cx, secY, cz)): SubchunkEntry {
    const existing = this.entries.get(sk);
    if (existing) {
      if (existing.rev === currentRev) {
        this.entries.delete(sk);
        this.entries.set(sk, existing);
        return existing;
      }
      existing.rev = -1;
      this.entries.delete(sk);
    }
    if (this.entries.size >= this.maxSubchunks) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = this.entries.get(oldestKey);
        if (oldest) oldest.rev = -1;
        this.entries.delete(oldestKey);
      }
    }
    const entry: SubchunkEntry = {
      cx,
      secY,
      cz,
      rev: currentRev,
      descs: new Array<unknown>(4096),
      flags: new Uint8Array(4096),
    };
    this.entries.set(sk, entry);
    return entry;
  }

  getEntry(cx: number, secY: number, cz: number, currentRev?: number): SubchunkEntry | null {
    const sk = subchunkKey(cx, secY, cz);
    const existing = this.entries.get(sk);
    if (!existing) return null;
    if (currentRev !== undefined && existing.rev !== currentRev) {
      existing.rev = -1;
      this.entries.delete(sk);
      return null;
    }
    return existing;
  }

  invalidatePos(x: number, y: number, z: number): boolean {
    const cx = Math.floor(x) >> 4;
    const secY = Math.floor(y) >> 4;
    const cz = Math.floor(z) >> 4;
    const sk = subchunkKey(cx, secY, cz);
    const existing = this.entries.get(sk);
    if (!existing) return false;
    existing.rev = -1;
    this.entries.delete(sk);
    return true;
  }

  invalidateColumn(cx: number, cz: number): number {
    let removed = 0;
    for (const [sk, entry] of this.entries) {
      if (entry.cx === cx && entry.cz === cz) {
        entry.rev = -1;
        this.entries.delete(sk);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      entry.rev = -1;
    }
    this.entries.clear();
  }
}

function parseSupportNormal(normal: any) {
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

export function hasCollisionOcclusion(view: any, from: any, dir: any) {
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
export function hasSturdySupport(cellDesc: any, normal: any) {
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

function stateFor(def: any,properties: any) {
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

export function intersects(a: any,b: any) {
  return [0,1,2].every(i => a[i]<b[i+3]-eps && a[i+3]>b[i]+eps);
}

export function entityBox(p: any,width=.6,height=1.8) {
  return [p.x-width/2,p.y,p.z-width/2,p.x+width/2,p.y+height,p.z+width/2];
}
// Java 1.20.1 expands both ends of every axis, including below the feet.
function pickupBoxes(feet: any,item: any,width?: any,height?: any): [number[], number[]] {
  const player=entityBox(feet,width,height);
  return [[player[0]-1,player[1]-.5,player[2]-1,player[3]+1,player[4]+.5,player[5]+1],entityBox(item,.25,.25)];
}
export const withinPickupBox=(feet: any,item: any,width?: any,height?: any)=>intersects(...pickupBoxes(feet,item,width,height));
export function pickupOffset(feet: any,item: any,width?: any,height?: any) {
  const [a,b]=pickupBoxes(feet,item,width,height);
  return [0,1,2].map(i=>Math.max(0,b[i]-a[i+3])-Math.max(0,a[i]-b[i+3]));
}
export const pickupGap=(feet: any,item: any,width?: any,height?: any)=>Math.hypot(...pickupOffset(feet,item,width,height));
// The envelope narrows linearly from the eye box to one click point. A
// shared t interval across all axes catches obstacles missed by corner rays.
function rayHits(a: any,b: any,box: any,pad: any) {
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
  source: any;
  data: any;
  named: Map<string, any>;
  isCellUncertain: any;
  isNavBlockedFn: any;
  isWriteFencedFn: any;
  hasActiveNavFencesFn: (() => boolean) | null;
  _isNavBlockedKeyFn: ((k: string, c: { x: number; y: number; z: number }) => boolean) | null;
  _atPaired: any;
  _atXYZ: ((x: number, y: number, z: number, colHint?: any) => any) | null;
  states: Map<number, any>;
  sectionIndex: SectionIndexLike | null;
  subchunkCache: SubchunkCache | null;
  _maxSubchunks: number;
  _localColRevs: Map<string, number>;
  _localSubchunkRevs: Map<number | string, number>;
  _localColSubchunkKeys: Map<string, Set<number | string>>;
  _localSubchunkSeq: number;
  _localClearEpoch: number;
  _localRevVersion: number;

  constructor(source: any,mcData: any=minecraftData(TARGET_MC_VERSION),opts: Record<string, any>={}) {
    if (mcData && !mcData.blocksByStateId && typeof mcData.isCellUncertain==='function') {
      opts=mcData;
      mcData=minecraftData(TARGET_MC_VERSION);
    }
    this.source=source; this.data=mcData; this.named=new Map();
    this.isCellUncertain=opts?.isCellUncertain ?? source?.isCellUncertain ?? null;
    this.isNavBlockedFn=opts?.isNavBlocked ?? source?.isNavBlocked ?? null;
    this.isWriteFencedFn=opts?.isWriteFenced ?? source?.isWriteFenced ?? null;
    this.hasActiveNavFencesFn=typeof opts?.hasActiveNavFences==='function'
      ? opts.hasActiveNavFences
      : (opts?.isNavBlocked!==undefined || opts?.isCellUncertain!==undefined)
        ? null
        : (typeof source?.hasActiveNavFences==='function' ? () => source.hasActiveNavFences() : null);
    this._isNavBlockedKeyFn=null;
    this._atPaired=null;
    this._atXYZ=null;
    if (!registryStates.has(mcData)) registryStates.set(mcData,new Map());
    this.states=registryStates.get(mcData);
    this.sectionIndex=(opts?.sectionIndex ?? source?.worldQuery?.sectionIndex ?? source?.session?.worldQuery?.sectionIndex ?? null) as SectionIndexLike | null;
    this._maxSubchunks=typeof opts?.maxSubchunks==='number' && opts.maxSubchunks>0 ? Math.floor(opts.maxSubchunks) : 512;
    this._localColRevs=new Map();
    this._localSubchunkRevs=new Map();
    this._localColSubchunkKeys=new Map();
    this._localSubchunkSeq=0;
    this._localClearEpoch=0;
    this._localRevVersion=0;
    this.subchunkCache=(opts?.subchunkCache as SubchunkCache | undefined) ?? (this._getWorld()!==null ? new SubchunkCache(this._maxSubchunks) : null);
  }
  _getSectionIndex(): SectionIndexLike | null {
    return this.sectionIndex ?? (this.source?.worldQuery?.sectionIndex ?? this.source?.session?.worldQuery?.sectionIndex ?? null) as SectionIndexLike | null;
  }
  localColRev(cx: number, cz: number): number {
    return this._localColRevs.get(`${cx},${cz}`) ?? 0;
  }
  _peekLocalSubchunkRev(cx: number, secY: number, cz: number): number {
    const rev = this._localSubchunkRevs.get(subchunkKey(cx, secY, cz)) ?? 0;
    return this._localClearEpoch * 4294967296 + rev;
  }
  _ensureLocalSubchunkRev(cx: number, secY: number, cz: number): number {
    const sk = subchunkKey(cx, secY, cz);
    let rev = this._localSubchunkRevs.get(sk);
    if (rev === undefined) {
      rev = ++this._localSubchunkSeq;
      this._localSubchunkRevs.set(sk, rev);
      const ck = `${cx},${cz}`;
      let set = this._localColSubchunkKeys.get(ck);
      if (!set) {
        set = new Set();
        this._localColSubchunkKeys.set(ck, set);
      }
      set.add(sk);
    }
    return this._localClearEpoch * 4294967296 + rev;
  }
  invalidatePos(pos: { x: number; y: number; z: number } | null | undefined): boolean {
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return false;
    const fx=Math.floor(pos.x), fy=Math.floor(pos.y), fz=Math.floor(pos.z);
    const cx=fx>>4, secY=fy>>4, cz=fz>>4;
    const ck=`${cx},${cz}`;
    const sk=subchunkKey(cx, secY, cz);
    this._localColRevs.set(ck, (this._localColRevs.get(ck) ?? 0)+1);
    this._localSubchunkRevs.set(sk, ++this._localSubchunkSeq);
    let set=this._localColSubchunkKeys.get(ck);
    if (!set) {
      set=new Set();
      this._localColSubchunkKeys.set(ck, set);
    }
    set.add(sk);
    this._localRevVersion++;
    return this.subchunkCache ? this.subchunkCache.invalidatePos(fx, fy, fz) : false;
  }
  invalidateColumn(cx: number, cz: number): number {
    if (!Number.isFinite(cx) || !Number.isFinite(cz)) return 0;
    const icx=Math.floor(cx), icz=Math.floor(cz);
    const ck=`${icx},${icz}`;
    this._localColRevs.set(ck, (this._localColRevs.get(ck) ?? 0)+1);
    const set=this._localColSubchunkKeys.get(ck);
    if (set) {
      for (const sk of set) this._localSubchunkRevs.delete(sk);
      this._localColSubchunkKeys.delete(ck);
    }
    this._localRevVersion++;
    return this.subchunkCache ? this.subchunkCache.invalidateColumn(icx, icz) : 0;
  }
  clearSubchunkCache(): void {
    this._localColRevs.clear();
    this._localSubchunkRevs.clear();
    this._localColSubchunkKeys.clear();
    this._localSubchunkSeq=0;
    this._localClearEpoch++;
    this._localRevVersion++;
    this.subchunkCache?.clear();
  }
  state(def: any,id: any) {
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
  isNavBlocked(pos: any) {
    if (!pos) return false;
    const fn=this.isNavBlockedFn ?? this.isCellUncertain;
    if (!fn) return false;
    const x=Math.floor(pos.x), y=Math.floor(pos.y), z=Math.floor(pos.z);
    return Boolean(fn(`${x},${y},${z}`,{x,y,z}));
  }
  isWriteFenced(pos: any) {
    if (!pos) return false;
    const fn=this.isWriteFencedFn ?? this.isCellUncertain;
    if (!fn) return false;
    const x=Math.floor(pos.x), y=Math.floor(pos.y), z=Math.floor(pos.z);
    return Boolean(fn(`${x},${y},${z}`,{x,y,z}));
  }
  fenced(pos: any) {
    return this.isWriteFenced(pos) || this.isNavBlocked(pos);
  }
  hasCollisionOcclusion(from: any,dir: any) {
    return hasCollisionOcclusion(this,from,dir);
  }
  withFenceOverrides({ isNavBlockedKey, isWriteFencedKey, hasActiveNavFences }: Record<string, any>={}) {
    const view=Object.create(this);
    if (isNavBlockedKey) {
      const checkActive = typeof hasActiveNavFences === 'function' ? hasActiveNavFences : null;
      view.hasActiveNavFencesFn = checkActive;
      view._isNavBlockedKeyFn = isNavBlockedKey;
      view.isNavBlocked=(p: any)=>{
        if (!p) return false;
        if (checkActive && !checkActive()) return false;
        const fx=Math.floor(p.x), fy=Math.floor(p.y), fz=Math.floor(p.z);
        return Boolean(isNavBlockedKey(`${fx},${fy},${fz}`,{x:fx,y:fy,z:fz}));
      };
      const base=this;
      const fastAtXYZ=(x: number, y: number, z: number, colHint: any = null)=>{
        const fx=Math.floor(x), fy=Math.floor(y), fz=Math.floor(z);
        if ((!checkActive || checkActive()) && isNavBlockedKey(`${fx},${fy},${fz}`,{x:fx,y:fy,z:fz})) {
          return base.describeFenced();
        }
        return typeof base._atKnown==='function' ? base._atKnown(fx,fy,fz,colHint) : base.atXYZ(fx,fy,fz,colHint);
      };
      const ownAt=(p: any,colHint=null)=>fastAtXYZ(p.x,p.y,p.z,colHint);
      view.at=ownAt;
      view._atPaired=ownAt;
      view._fenceOverrideAt=ownAt;
      view._atXYZ=fastAtXYZ;
      view.atXYZ=function(x: number, y: number, z: number, colHint: any = null) {
        if (this.at===ownAt) return fastAtXYZ(x,y,z,colHint);
        if (this._atPaired===this.at && this._atXYZ) return this._atXYZ(x,y,z,colHint);
        return this.at({x,y,z},colHint);
      };
    }
    if (isWriteFencedKey) {
      view.isWriteFenced=(p: any)=>{
        if (!p) return false;
        const fx=Math.floor(p.x), fy=Math.floor(p.y), fz=Math.floor(p.z);
        return Boolean(isWriteFencedKey(`${fx},${fy},${fz}`,{x:fx,y:fy,z:fz}));
      };
    }
    view.fenced=(p: any)=>view.isWriteFenced(p) || view.isNavBlocked(p);
    return view;
  }
  withoutWriteFences(excludedKeys: any) {
    if (!excludedKeys) return this;
    const owk=typeof excludedKeys==='string' ? excludedKeys : null;
    return this.withFenceOverrides({
      isWriteFencedKey: owk
        ? (k: any,c: any)=>k===owk ? false : Boolean(this.isWriteFenced?.(c))
        : (k: any,c: any)=>excludedKeys.has(k) ? false : Boolean(this.isWriteFenced?.(c)),
    });
  }
  describe(block: any) {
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
  classify(name: any,id: any,properties: any,rawShapes: any,def: any) {
    const shapes=Object.freeze(rawShapes.map((s: any)=>Object.freeze([...s])));
    const maxY=shapes.reduce((h: any,s: any)=>Math.max(h,s[4]),0);
    const isLava=isLavaBlockName(name);
    const isWaterVolume=isWaterBlockName(name) && !shapes.length;
    const isWaterlogged=isWaterloggedState(properties);
    const isPortal = name === 'nether_portal' || name === 'end_portal' || name === 'end_gateway';
    const isSculkSensor = name === 'sculk_sensor' || name === 'calibrated_sculk_sensor' || name === 'sculk_shrieker';
    const isHazard = isLava || FIRE_BLOCKS.has(name) || isPortal ||
      /^(magma_block|cactus|sweet_berry_bush|powder_snow|wither_rose|cobweb)$/.test(name) ||
      (name.endsWith('campfire') && properties.lit !== false);
    const isWoodenDoorLike=wood.test(name);
    const isFullBlock=shapes.length===1 && shapes[0].every((v: any,i: any)=>v===cube[0][i]);
    // A narrow upright panel or a 1.5-high wall is not a landing surface.
    const isPointedDripstone=name==='pointed_dripstone';
    const isSolidFloor=!isHazard && !isPointedDripstone && maxY>0 && maxY<=1 && shapes.some((s: any)=>s[4]===maxY &&
      s[0]<=.5 && s[3]>=.5 && s[2]<=.5 && s[5]>=.5) && !name.endsWith('_fence_gate');
    const isReplaceable = REPLACEABLE_BLOCKS.has(name) ||
      (name==='snow' && (properties.layers==null || Number(properties.layers)<=1));
    return Object.freeze({ loaded:true,fenced:false,name,stateId:id,properties:Object.freeze(properties),shapes,minY:shapes.length?Math.min(...shapes.map((s: any)=>s[1])):0,
      maxY,isFullBlock,isSolidFloor,isAir:isAirBlockName(name),isReplaceable,isWater:isWaterVolume || isWaterlogged,isWaterVolume,isWaterlogged,
      isLava,isHazard,isPortal,isSculkSensor,isPointedDripstone,isIce:/^(ice|packed_ice|blue_ice|frosted_ice)$/.test(name),
      isFalling:isFallingBlockName(name),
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
  _atKnown(x: any,y: any,z: any,colHint: any=null) {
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
  atXYZ(x: number, y: number, z: number, colHint: any = null) {
    if (this._atPaired === this.at && this._atXYZ) {
      return this._atXYZ(x, y, z, colHint);
    }
    if (this.at !== TerrainView.prototype.at) {
      return this.at({ x, y, z }, colHint);
    }
    const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
    if (this.isNavBlockedFn || this.isCellUncertain || this.isNavBlocked !== TerrainView.prototype.isNavBlocked) {
      if ((!this.hasActiveNavFencesFn || this.hasActiveNavFencesFn()) && this.isNavBlocked({ x: fx, y: fy, z: fz })) {
        return fenced;
      }
    }
    return this._atKnown(fx, fy, fz, colHint);
  }
  at(pos: any,colHint: any=null) {
    const x=Math.floor(pos.x), y=Math.floor(pos.y), z=Math.floor(pos.z);
    if (this.isNavBlockedFn || this.isCellUncertain || this.isNavBlocked !== TerrainView.prototype.isNavBlocked) {
      if ((!this.hasActiveNavFencesFn || this.hasActiveNavFencesFn()) && this.isNavBlocked({x,y,z})) return fenced;
    }
    return this._atKnown(x,y,z,colHint);
  }
  // A search snapshot is disposable. Lookahead and execution always start with fresh reads.
  cached() {
    const hasCustomAt=this.at!==TerrainView.prototype.at && this.at!==(this as Record<string, unknown>)._fenceOverrideAt;
    const world=hasCustomAt ? null : this._getWorld();
    const snapMinY=world ? (this.source?.game?.minY ?? this.source?.session?.bot?.game?.minY ?? DEFAULT_MIN_Y) : DEFAULT_MIN_Y;
    const snapHeight=world ? (this.source?.game?.height ?? this.source?.session?.bot?.game?.height ?? DEFAULT_WORLD_HEIGHT) : DEFAULT_WORLD_HEIGHT;
    const states=this.states;
    const blocksByStateId=this.data?.blocksByStateId;
    const persistent=hasCustomAt || world===null ? null : (this.subchunkCache ?? (this.subchunkCache=new SubchunkCache(this._maxSubchunks)));
    const cache=persistent ?? new SubchunkCache(this._maxSubchunks);
    const isPersistent=Boolean(persistent);
    const secIdx=hasCustomAt ? null : this._getSectionIndex();
    const hasSubchunkRev=Boolean(secIdx && (typeof secIdx.ensureSubchunkRev==='function' || typeof secIdx.getSubchunkRev==='function'));
    const getRev=hasSubchunkRev
      ? (cx: number, secY: number, cz: number)=>(secIdx!.clearEpoch ? secIdx!.clearEpoch*4294967296 : 0)+(secIdx!.ensureSubchunkRev ? secIdx!.ensureSubchunkRev(cx,secY,cz) : secIdx!.getSubchunkRev!(cx,secY,cz))
      : secIdx
        ? (cx: number, _secY: number, cz: number)=>(secIdx.clearEpoch ? secIdx.clearEpoch*4294967296 : 0)+(secIdx.ensureColumnRev ? secIdx.ensureColumnRev(cx,cz) : secIdx.getColumnRev(cx,cz))
        : (cx: number, secY: number, cz: number)=>this._ensureLocalSubchunkRev(cx,secY,cz);
    const peekRev=hasSubchunkRev
      ? (cx: number, secY: number, cz: number)=>(secIdx!.clearEpoch ? secIdx!.clearEpoch*4294967296 : 0)+(secIdx!.getSubchunkRev ? secIdx!.getSubchunkRev(cx,secY,cz) : secIdx!.ensureSubchunkRev!(cx,secY,cz))
      : secIdx
        ? (cx: number, _secY: number, cz: number)=>(secIdx.clearEpoch ? secIdx.clearEpoch*4294967296 : 0)+secIdx.getColumnRev(cx,cz)
        : (cx: number, secY: number, cz: number)=>this._peekLocalSubchunkRev(cx,secY,cz);
    const columns=new Set<string>(), loadedColumns=new Set<string>(), unloadedColumns=new Set<string>();
    const readSubchunks=new Map<number | string, Uint8Array>();
    const colHint={ cx:null as number | null, cz:null as number | null, col:null as unknown };
    let hot: { cx: number; secY: number; cz: number; ck: string; entry: SubchunkEntry; readBits: Uint8Array } | null = null;
    const view=Object.create(this);
    const hasNavFence=Boolean(
      !hasCustomAt && (
        this.isNavBlockedFn ||
        this.isCellUncertain ||
        this._isNavBlockedKeyFn ||
        this.isNavBlocked!==TerrainView.prototype.isNavBlocked
      )
    );
    const hasActiveNavFences=this.hasActiveNavFencesFn;
    const directNavKeyFn=this._isNavBlockedKeyFn ?? (this.isNavBlocked===TerrainView.prototype.isNavBlocked ? (this.isNavBlockedFn ?? this.isCellUncertain) : null);
    const customRead=hasCustomAt
      ? (this._atPaired===this.at && this._atXYZ
        ? (x: number, y: number, z: number)=>this._atXYZ!(x,y,z) as Record<string, unknown>
        : (x: number, y: number, z: number)=>this.at({x,y,z}) as Record<string, unknown>)
      : null;
    const getHot=(cx: number, secY: number, cz: number)=>{
      if (hot && hot.cx===cx && hot.secY===secY && hot.cz===cz && hot.entry.rev>=0 && peekRev(cx,secY,cz)===hot.entry.rev) {
        return hot;
      }
      const rev=getRev(cx,secY,cz);
      const sk=subchunkKey(cx,secY,cz);
      const entry=cache.getOrCreate(cx,secY,cz,rev,sk);
      let readBits=readSubchunks.get(sk);
      if (!readBits) {
        readBits=new Uint8Array(512);
        readSubchunks.set(sk,readBits);
      }
      const ck=(hot && hot.cx===cx && hot.cz===cz) ? hot.ck : `${cx},${cz}`;
      hot={ cx, secY, cz, ck, entry, readBits };
      return hot;
    };
    const markRead=(h: { cx: number; cz: number; ck: string; readBits: Uint8Array }, idx: number, v: Record<string, unknown>)=>{
      const byteIdx=idx>>3;
      const bitMask=1<<(idx&7);
      if ((h.readBits[byteIdx] & bitMask)===0) {
        h.readBits[byteIdx]|=bitMask;
        const ck=h.ck;
        columns.add(ck);
        if (v.loaded) {
          loadedColumns.add(ck);
          unloadedColumns.delete(ck);
        } else if (!world || !getLoadedColumn(world,h.cx,h.cz)) {
          if (!loadedColumns.has(ck)) unloadedColumns.add(ck);
        }
      }
    };
    const readKnown=(x: number, y: number, z: number): Record<string, unknown>=>{
      if (customRead) return customRead(x,y,z);
      if (world) {
        const stateId=readColumnStateId(world,x,y,z,snapMinY,snapHeight,colHint);
        if (stateId===null) return unloaded as unknown as Record<string, unknown>;
        if (stateId!==undefined) {
          const cached=states.get(stateId);
          if (cached) return cached;
          const def=blocksByStateId[stateId];
          return def ? this.state(def,stateId) : (unloaded as unknown as Record<string, unknown>);
        }
      }
      const p=new Vec3(x,y,z);
      return this.describe(this.source.rawBlock ? this.source.rawBlock(p) : this.source.blockAt(p,false));
    };
    const fastAtXYZ=(px: number, py: number, pz: number)=>{
      const x=Math.floor(px), y=Math.floor(py), z=Math.floor(pz);
      const cx=x>>4, secY=y>>4, cz=z>>4;
      const idx=((y&15)<<8) | ((z&15)<<4) | (x&15);
      const h=getHot(cx,secY,cz);
      if (hasNavFence && (!hasActiveNavFences || hasActiveNavFences())) {
        const blocked = directNavKeyFn
          ? Boolean(directNavKeyFn(`${x},${y},${z}`,{x,y,z}))
          : this.isNavBlocked({x,y,z});
        if (blocked) {
          markRead(h,idx,fenced as unknown as Record<string, unknown>);
          return fenced;
        }
      }
      if ((h.entry.flags[idx] & SC_BIT_CACHED)!==0) {
        cache.hits++;
        const cachedDesc=h.entry.descs[idx] as Record<string, unknown>;
        markRead(h,idx,cachedDesc);
        return cachedDesc;
      }
      cache.misses++;
      const v=readKnown(x,y,z);
      if (!isPersistent || !v.fenced) {
        h.entry.descs[idx]=v;
        h.entry.flags[idx]=computeSubchunkFlags(v);
      }
      markRead(h,idx,v);
      return v;
    };
    const ownAt=(p: { x: number; y: number; z: number })=>fastAtXYZ(p.x,p.y,p.z);
    view.at=ownAt;
    view._atPaired=ownAt;
    view._atXYZ=fastAtXYZ;
    view.atXYZ=function(x: number, y: number, z: number) {
      if (this.at===ownAt) return fastAtXYZ(x,y,z);
      if (this._atPaired===this.at && this._atXYZ) return this._atXYZ(x,y,z);
      return this.at({x,y,z});
    };
    view.loadedColumns=loadedColumns;
    view.unloadedColumns=unloadedColumns;
    view._isCachedSnapshot=true;
    view.subchunkCache=cache;
    view.hasRead=(p: { x: number; y: number; z: number })=>{
      const x=Math.floor(p.x), y=Math.floor(p.y), z=Math.floor(p.z);
      const cx=x>>4, secY=y>>4, cz=z>>4;
      const idx=((y&15)<<8) | ((z&15)<<4) | (x&15);
      const bits=(hot && hot.cx===cx && hot.secY===secY && hot.cz===cz)
        ? hot.readBits
        : readSubchunks.get(subchunkKey(cx,secY,cz));
      return bits ? (bits[idx>>3] & (1<<(idx&7)))!==0 : false;
    };
    view.hasReadColumn=(p: { x: number; z: number })=>columns.has(`${Math.floor(p.x)>>4},${Math.floor(p.z)>>4}`);
    return view;
  }
  withChanges(changes: any) {
    if (!changes?.size) return this;
    const view=Object.create(this);
    view._hasEdits=true;
    const changedCols=new Set<string>((this as any)._changedCols ?? []);
    for (const k of changes.keys()) {
      const first=k.indexOf(','), last=k.lastIndexOf(',');
      if (first>0 && last>first) changedCols.add(`${k.slice(0,first)},${k.slice(last+1)}`);
    }
    view._changedCols=changedCols;
    let trackedSize = changes.size;
    let aabb: ChangesAabb | null = computeChangesAabb(changes);
    const base = this;
    const fastAtXYZ = (x: number, y: number, z: number) => {
      const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
      if (changes.size !== trackedSize) {
        trackedSize = changes.size;
        aabb = computeChangesAabb(changes);
      }
      if (!aabb || (fx >= aabb.minX && fx <= aabb.maxX && fy >= aabb.minY && fy <= aabb.maxY && fz >= aabb.minZ && fz <= aabb.maxZ)) {
        const hit = changes.get(`${fx},${fy},${fz}`);
        if (hit !== undefined) return hit;
      }
      return base.atXYZ(fx, fy, fz);
    };
    const ownAt = (p: any) => fastAtXYZ(p.x, p.y, p.z);
    view.at = ownAt;
    view._atPaired = ownAt;
    view._atXYZ = fastAtXYZ;
    view.atXYZ = function(x: number, y: number, z: number) {
      if (this.at === ownAt) return fastAtXYZ(x, y, z);
      if (this._atPaired === this.at && this._atXYZ) return this._atXYZ(x, y, z);
      return this.at({ x, y, z });
    };
    return view;
  }
  // Cells contributing a collision to an axis-aligned swept player box.
  obstacles(box: any) {
    const hits=[];
    const x0=Math.floor(box[0]+eps), x1=box[3]-eps;
    const z0=Math.floor(box[2]+eps), z1=box[5]-eps;
    const y0=Math.floor(box[1]+eps)-1, y1=box[4]-eps;
    const b0=box[0], b1=box[1], b2=box[2], b3=box[3], b4=box[4], b5=box[5];
    for (let x=x0;x<x1;x++)
      for (let z=z0;z<z1;z++)
        for (let y=y0;y<y1;y++) {
          const b=this.atXYZ(x,y,z);
          if (b.loaded && !b.fenced && b.name==='scaffolding') continue;
          const boxes=!b.loaded || b.fenced || b.isHazard ? cube : b.shapes;
          for (let i=0;i<boxes.length;i++) {
            const s=boxes[i];
            if (b0<x+s[3]-eps && b3>x+s[0]+eps &&
              b1<y+s[4]-eps && b4>y+s[1]+eps && b2<z+s[5]-eps && b5>z+s[2]+eps) {
              hits.push({pos:{x,y,z},b});
              break;
            }
          }
        }
    return hits;
  }
  hasObstacleInBounds(b0: number, b1: number, b2: number, b3: number, b4: number, b5: number): boolean {
    const x0=Math.floor(b0+eps), x1=b3-eps;
    const z0=Math.floor(b2+eps), z1=b5-eps;
    const y0=Math.floor(b1+eps)-1, y1=b4-eps;
    for (let x=x0;x<x1;x++)
      for (let z=z0;z<z1;z++)
        for (let y=y0;y<y1;y++) {
          const b=this.atXYZ(x,y,z);
          if (b.loaded && !b.fenced && b.name==='scaffolding') continue;
          const boxes=!b.loaded || b.fenced || b.isHazard ? cube : b.shapes;
          for (let i=0;i<boxes.length;i++) {
            const s=boxes[i];
            if (b0<x+s[3]-eps && b3>x+s[0]+eps &&
              b1<y+s[4]-eps && b4>y+s[1]+eps && b2<z+s[5]-eps && b5>z+s[2]+eps) {
              return true;
            }
          }
        }
    return false;
  }
  bodyBox(p: any,surfaceY=p.y) {
    const px=p.x+.5, pz=p.z+.5;
    return [px-.3,surfaceY,pz-.3,px+.3,surfaceY+1.8,pz+.3];
  }
  bodyBoxAt(p: any,width=.6,height=1.8,pad?: { x: number; y: number; z: number }) {
    const half=width/2;
    const px=pad?pad.x:0, py=pad?pad.y:0, pz=pad?pad.z:0;
    return [p.x-half-px,p.y,p.z-half-pz,p.x+half+px,p.y+height+py,p.z+half+pz];
  }
  hasBodyClearanceXYZ(x: number, y: number, z: number, surfaceY = y): boolean {
    const px = x + 0.5, pz = z + 0.5;
    return !this.hasObstacleInBounds(px - 0.3, surfaceY, pz - 0.3, px + 0.3, surfaceY + 1.8, pz + 0.3);
  }
  hasBodyClearance(pos: any,surfaceY=pos.y) {
    const px = pos.x + 0.5, pz = pos.z + 0.5;
    return !this.hasObstacleInBounds(px - 0.3, surfaceY, pz - 0.3, px + 0.3, surfaceY + 1.8, pz + 0.3);
  }
  surfaceAtXYZ(px: number, py: number, pz: number) {
    const b0 = this.atXYZ(px, py, pz);
    const h0 = py + b0.maxY;
    if (b0.isSolidFloor && Math.floor(h0 + eps) === py && this.hasBodyClearanceXYZ(px, py, pz, h0)) return h0;
    const b1 = this.atXYZ(px, py - 1, pz);
    const h1 = py - 1 + b1.maxY;
    if (b1.isSolidFloor && Math.floor(h1 + eps) === py && this.hasBodyClearanceXYZ(px, py, pz, h1)) return h1;
    return null;
  }
  surfaceAt(pos: any) {
    return this.surfaceAtXYZ(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
  }
  transitionBoxes(from: any,to: any) {
    const h=Math.max(from.y,to.y), a=this.bodyBox(from,h), b=this.bodyBox(to,h);
    const span=[
      a[0]<b[0]?a[0]:b[0], a[1]<b[1]?a[1]:b[1], a[2]<b[2]?a[2]:b[2],
      a[3]>b[3]?a[3]:b[3], a[4]>b[4]?a[4]:b[4], a[5]>b[5]?a[5]:b[5],
    ];
    const low=from.y<to.y ? from : to, vertical=this.bodyBox(low);
    vertical[4]=h+1.8;
    return [span,vertical];
  }
  canStepBetween(from: any,to: any,{jump=true,maxDropDown=3}: Record<string, any>={}) {
    const dy=to.y-from.y;
    return dy<=(jump?1.25:.6)+eps && dy>=-maxDropDown &&
      this.transitionBoxes(from,to).every(box=>!this.obstacles(box).length);
  }
  waterSurface(p: any) {
    const cx=Math.floor(p.x), cy=Math.floor(p.y), cz=Math.floor(p.z);
    const b=this.atXYZ(cx,cy,cz);
    if (!b.isWater) return null;
    const level=Number(b.properties.level??0);
    return cy+(this.atXYZ(cx,cy+1,cz).isWater?1:(8-(level>=8?0:level))/9);
  }
  // An open, still source cell. Check the local flow gradient, including a
  // drop into a lower water neighbour. Waterlogged shapes and bubble columns
  // are not landing media even if their fluid level happens to be zero.
  stillWater(pos: any) {
    const px=Math.floor(pos.x), py=Math.floor(pos.y), pz=Math.floor(pos.z);
    const b=this.atXYZ(px,py,pz);
    if (!b.isWaterVolume || b.name!=='water' || b.properties.level!==0) return false;
    for (let i=0;i<sides.length;i++) {
      const qx=px+sides[i][0], qz=pz+sides[i][1];
      const n=this.atXYZ(qx,py,qz);
      if (!n.loaded || n.fenced || n.isHazard || n.isPointedDripstone) return false;
      if (n.isWater) {
        if (!(n.isWaterVolume && n.name==='water' && n.properties.level===0)) return false;
        continue;
      }
      const below=this.atXYZ(qx,py-1,qz);
      if (!below.loaded || below.isHazard || below.isPointedDripstone || below.isWater) return false;
    }
    return true;
  }
  breathable(p: any) {
    const b=this.atXYZ(p.x,p.y,p.z), surface=this.waterSurface(p);
    if (!b.loaded || b.fenced || b.isHazard || b.isFullBlock) return false;
    if (b.name==='bubble_column') return true;
    return surface===null || p.y>=surface;
  }
  clearRay(a: any,b: any,pad?: any) {
    if (![a?.x,a?.y,a?.z,b?.x,b?.y,b?.z].every(Number.isFinite)) return false;
    // Interaction rays are short (<=4.5). Include protrusions from the voxel below.
    if (distance(a,b)<=4.5) {
      const lo=(k: any)=>Math.floor(Math.min(a[k]-(pad?.[k]??0),b[k]));
      const hi=(k: any)=>Math.floor(Math.max(a[k]+(pad?.[k]??0),b[k]));
      for (let x=lo('x');x<=hi('x');x++)
        for (let z=lo('z');z<=hi('z');z++)
          for (let y=lo('y')-1;y<=hi('y');y++) {
            const v=this.atXYZ(x,y,z);
            if ((v.loaded?v.shapes:cube).some((s: any)=>rayHits(a,b,s.map((n: any,i: any)=>n+[x,y,z][i%3]),pad))) return false;
          }
      return true;
    }
    const padRadius=(v: any)=>Number.isFinite(v)&&v>0?Math.ceil(v):0;
    const rx=padRadius(pad?.x), ry=padRadius(pad?.y), rz=padRadius(pad?.z);
    const seen=new Set();
    const hitVoxel=(vx: any,vy: any,vz: any)=>{
      const k=`${vx},${vy},${vz}`;
      if (seen.has(k)) return false;
      seen.add(k);
      const v=this.atXYZ(vx,vy,vz);
      return (v.loaded?v.shapes:cube).some((s: any)=>rayHits(a,b,s.map((n: any,i: any)=>n+[vx,vy,vz][i%3]),pad));
    };
    const visit=(cx: any,cy: any,cz: any)=>{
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
    const initAxis=(start: any,cur: any,end: any,delta: any)=>{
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
