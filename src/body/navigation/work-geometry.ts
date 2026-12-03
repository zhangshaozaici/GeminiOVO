import { LIMITS } from '../../contracts/index.js';
import { distance, hasCollisionOcclusion, intersects, offset } from './terrain.js';

export const STOP_XZ=.19, STOP_Y=.09;
const PLAN_PAD=.07;
const keys=['x','y','z'] as const, eps=1e-4;
const box=[0,0,0,1,1,1];
const faces=[[1,1],[0,1],[0,-1],[2,1],[2,-1],[1,-1]];
const cap: Record<string, number>=Object.freeze({place:LIMITS.BUILD_SMALL_MAX_REACH,dig:4.5,use:LIMITS.BUILD_SMALL_MAX_REACH});
const planningCap: Record<string, number>=Object.freeze({place:4.0,dig:4.25,use:4.0});
const pad: Record<string, number>={x:PLAN_PAD,y:STOP_Y,z:PLAN_PAD};
const coords=(a: any)=>keys.map(k=>a[k]);
const xyz=([x,y,z]: number[])=>({x,y,z});
const translated=(shape: any,p: any)=>shape.map((x: any,i: any)=>x+p[keys[i%3]]);
const inset=(v: any,lo: any,hi: any)=>Math.min(hi,Math.max(lo,v));
const sameCell=(a: any,b: any)=>keys.every(k=>a?.[k]===b?.[k]);
const finitePoint=(p: any)=>keys.every(k=>Number.isFinite(p?.[k]));

// Footprints describe space reserved by the placement, not just the default
// state's collision shape. Keep the full cells clear for all legal variants.
export function placementCells(target: any,opts: Record<string, any>={}) {
  const spec=opts.placementSpec, anchor=spec?.anchor??opts.anchor;
  if (anchor && !sameCell(anchor,target)) return null;
  const footprint=opts.footprint??spec?.footprint;
  if (footprint==null) return [target];
  if (!Array.isArray(footprint)) return null;
  const cells=footprint.map(c=>c?.pos??c);
  return cells.every(c=>keys.every(k=>Number.isSafeInteger(c?.[k]))) && cells.some(c=>sameCell(c,target)) ? cells : null;
}

function overlapsPlacement(terrain: any,pose: any,cells: any,opts: any,envelope?: any) {
  const body=terrain.bodyBoxAt(pose.feet,pose.width,pose.height,envelope);
  const spec=opts.placementSpec;
  if (cells.length!==1 || opts.nonFull===false || (opts.isFullBlock??spec?.isFullBlock)===true)
    return cells.some((p: any)=>intersects(body,translated(box,p)));
  // A single partial or empty-collision block can leave useful room around the actor.
  // Distinguish known-empty collision boxes (shapes = []) from unloaded/missing data ([box]).
  const [p]=cells;
  const entry=(opts.footprint??spec?.footprint)?.[0], ids=entry?.allowedStateIds;
  if (ids?.length || ids?.size) {
    for (const stateId of ids) {
      const state=terrain.describe({stateId});
      if (state.loaded && Array.isArray(state.shapes)) {
        if (!state.shapes.length) continue;
        if (state.shapes.some((shape: any)=>intersects(body,translated(shape,p)))) return true;
      } else if (intersects(body,translated(box,p))) {
        return true;
      }
    }
    return false;
  }
  const explicit=Array.isArray(opts.nonFull)?opts.nonFull:opts.collisionBoxes??spec?.collisionBoxes;
  const hasExplicitBoxes=Array.isArray(explicit) && explicit.every(s=>Array.isArray(s) && s.length===6 &&
    s.every(Number.isFinite) && [0,1,2].every(i=>s[i+3]>s[i]));
  if (hasExplicitBoxes) {
    if (!explicit.length) return false;
    return explicit.some(shape=>intersects(body,translated(shape,p)));
  }
  return intersects(body,translated(box,p));
}

// Clicking the open half of the same slab would write the clicked block,
// not the authorised target cell. Use a different face or support instead.
function replacesSlab(terrain: any,block: any,support: any,normal: any,delta: any) {
  if (!block?.endsWith('_slab')) return false;
  const live=terrain.at(support);
  if (live.name!==block) return false;
  return live.properties.type==='bottom' && (normal.y>0 || normal.y===0 && delta.y>.5) ||
    live.properties.type==='top' && (normal.y<0 || normal.y===0 && delta.y<=.5);
}

export function intersectRayBox(eye: any, dir: any, limitOrBox: any, boxArg: any) {
  const limit = Array.isArray(limitOrBox) ? (Number.isFinite(boxArg) ? boxArg : Infinity) : limitOrBox;
  const boxCoords = Array.isArray(limitOrBox) ? limitOrBox : boxArg;
  if (!eye || !dir || !Array.isArray(boxCoords) || boxCoords.length < 6) return null;

  let tEnter = 0;
  let tBoxExit = Infinity;
  let enterAxis = null;
  let enterSign = 0;
  for (let i = 0; i < 3; i++) {
    const axis = keys[i];
    const origin = eye[axis];
    const d = dir[axis];
    const minB = boxCoords[i];
    const maxB = boxCoords[i + 3];
    if (Math.abs(d) < 1e-12) {
      if (origin <= minB + 1e-9 || origin >= maxB - 1e-9) return null;
      continue;
    }
    const invD = 1 / d;
    let t1 = (minB - origin) * invD;
    let t2 = (maxB - origin) * invD;
    const nSign = d > 0 ? -1 : 1;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tEnter) {
      tEnter = t1;
      enterAxis = axis;
      enterSign = nSign;
    } else if (t1 === 0 && tEnter === 0 && enterAxis === null && t2 > 0) {
      enterAxis = axis;
      enterSign = nSign;
    }
    if (t2 < tBoxExit) tBoxExit = t2;
    if (tEnter >= tBoxExit - 1e-7) return null;
  }
  if (tEnter < 0 || tEnter > limit || tBoxExit <= tEnter + 1e-7) return null;
  if (enterAxis === null) {
    let bestAxis = 'y', bestAbs = -1;
    for (const axis of keys) {
      const a = Math.abs(dir[axis]);
      if (a > bestAbs) { bestAbs = a; bestAxis = axis; }
    }
    enterAxis = bestAxis;
    enterSign = dir[bestAxis] > 0 ? -1 : 1;
  }
  const normal: Record<string, number> = { x: 0, y: 0, z: 0 };
  normal[enterAxis] = enterSign;
  return { t: tEnter, normal };
}

export function raycastFirstHit(terrain: any, eye: any, aimPoint: any, { stopAtFluid = false, maxDist = cap.use, extendToMaxDist = false }: { stopAtFluid?: boolean; maxDist?: number; extendToMaxDist?: boolean } = {}) {
  if (!terrain || !eye || !aimPoint) return null;
  if (!keys.every((k) => Number.isFinite(eye[k]) && Number.isFinite(aimPoint[k]))) return null;
  const d = { x: aimPoint.x - eye.x, y: aimPoint.y - eye.y, z: aimPoint.z - eye.z };
  const len = Math.hypot(d.x, d.y, d.z);
  if (len < 1e-6) return null;
  const dir = { x: d.x / len, y: d.y / len, z: d.z / len };
  const limit = extendToMaxDist ? maxDist : Math.min(maxDist, len + 0.05);
  const end = { x: eye.x + dir.x * limit, y: eye.y + dir.y * limit, z: eye.z + dir.z * limit };
  const minX = Math.floor(Math.min(eye.x, end.x)) - 1;
  const maxX = Math.floor(Math.max(eye.x, end.x)) + 1;
  const minY = Math.floor(Math.min(eye.y, end.y)) - 1;
  const maxY = Math.floor(Math.max(eye.y, end.y)) + 1;
  const minZ = Math.floor(Math.min(eye.z, end.z)) - 1;
  const maxZ = Math.floor(Math.max(eye.z, end.z)) + 1;

  let best = null;
  for (let vx = minX; vx <= maxX; vx++) {
    for (let vy = minY; vy <= maxY; vy++) {
      for (let vz = minZ; vz <= maxZ; vz++) {
        const b = terrain.at({ x: vx, y: vy, z: vz });
        let boxes;
        if (!b.loaded) {
          boxes = [box];
        } else {
          boxes = b.shapes?.length ? [...b.shapes] : [];
          if (stopAtFluid && (b.isWaterVolume || b.isWaterlogged || b.isLava || b.name === 'powder_snow')) {
            boxes.push([0, 0, 0, 1, 8 / 9, 1]);
          }
        }
        if (!boxes.length) continue;
        for (const s of boxes) {
          const hit = intersectRayBox(eye, dir, limit, [vx + s[0], vy + s[1], vz + s[2], vx + s[3], vy + s[4], vz + s[5]]);
          if (!hit) continue;
          if (!best || hit.t < best.t) {
            best = {
              pos: { x: vx, y: vy, z: vz },
              normal: hit.normal,
              point: { x: eye.x + dir.x * hit.t, y: eye.y + dir.y * hit.t, z: eye.z + dir.z * hit.t },
              t: hit.t,
              block: b,
            };
          }
        }
      }
    }
  }
  return best;
}

export function hasExposedSurface(terrain: any, target: any, opts: Record<string, any> = {}) {
  if (!terrain || !target) return true;
  const b = terrain.at(target);
  if (!b.loaded) return !opts.openFace;
  if (opts.eye) {
    const inside = keys.every((k) => opts.eye[k] >= target[k] && opts.eye[k] <= target[k] + 1);
    if (inside) return true;
  }
  const reqN = opts.normal;
  for (const [i, sign] of faces) {
    const n = [0, 0, 0];
    n[i] = sign;
    if (reqN && (n[0] !== reqN.x || n[1] !== reqN.y || n[2] !== reqN.z)) continue;
    const adj = terrain.at({ x: target.x + n[0], y: target.y + n[1], z: target.z + n[2] });
    if (opts.openFace) {
      if (adj.loaded && !adj.fenced && !adj.isLava &&
          !hasCollisionOcclusion(terrain, target, { x: n[0], y: n[1], z: n[2] })) {
        return true;
      }
      continue;
    }
    if (!adj.loaded || !hasCollisionOcclusion(terrain, target, { x: n[0], y: n[1], z: n[2] })) return true;
  }
  return false;
}

const resolveGeometryPose=(pose: any,feet: any,opts: Record<string, any>={})=>{
  const sneak=opts.sneak===true;
  const rawH=pose.height??(sneak?1.5:1.8), rawE=pose.eyeHeight??(sneak?1.27:1.62);
  return {
    feet,
    width:pose.width??.6,
    height:sneak?Math.min(rawH,1.5):rawH,
    eyeHeight:sneak?Math.min(rawE,1.27):rawE,
  };
};

// A view, not a cache of decisions. Search uses a predicted view; an input
// can only be sent using a witness checked again against the live view.
export class WorldGeometry {
  terrain: any;
  constructor(terrain: any) { this.terrain=terrain; }
  static pose(entity: any,opts: Record<string, any>={}) {
    return resolveGeometryPose(entity,entity.position,opts);
  }
  plan(mode: any,stand: any,target: any,opts: Record<string, any>={}) {
    const geomPose=resolveGeometryPose(stand,offset(stand,.5,0,.5),opts);
    if (this.terrain.obstacles(this.terrain.bodyBoxAt(geomPose.feet,geomPose.width,geomPose.height,pad)).length) return null;
    const cells=mode==='place' ? placementCells(target,opts) : [];
    if (!cells || cells.length>1 && overlapsPlacement(this.terrain,geomPose,cells,opts,pad)) return null;
    for (const lift of mode==='place' && opts.jump!==false ? [0,1.03] : [0]) {
      const pose={...geomPose,feet:offset(geomPose.feet,0,lift,0)};
      if (this.terrain.obstacles(this.terrain.bodyBoxAt(pose.feet,pose.width,pose.height,pad)).length) continue;
      const hit=this.hit(mode,pose,target,{...opts,planning:true});
      if (hit) return {...hit,stand,jumping:lift>0};
    }
    return null;
  }
  ready(mode: any,pose: any,target: any,opts: Record<string, any>={}) {
    const resolved={...pose,...resolveGeometryPose(pose,pose.feet,opts)};
    const cells=mode==='place' ? placementCells(target,opts) : [];
    if (!cells || cells.length>1 && overlapsPlacement(this.terrain,resolved,cells,opts)) return null;
    const hit=this.hit(mode,resolved,target,opts);
    if (hit || mode!=='place' || opts.jump===false) return hit;
    const feet=offset(resolved.feet,0,1.03,0);
    if (this.terrain.obstacles(this.terrain.bodyBoxAt(feet,resolved.width,resolved.height)).length) return null;
    const jump=this.hit(mode,{...resolved,feet},target,opts);
    return jump && {...jump,jumping:true};
  }
  diagnoseHit(mode: any,pose: any,target: any) {
    const diagnosis: Record<string, any>={};
    const hit=this.hit(mode,pose,target,{diagnosis});
    if (hit) return {ok:true,hit};
    const occluderPos=diagnosis.first?.pos;
    return {ok:false,reason:diagnosis.inReach?'occluded':'out_of_reach',
      ...(occluderPos && {occluderPos,blockerPos:occluderPos})};
  }
  *surfaces(mode: any,target: any,opts: Record<string, any>={}) {
    const t=this.terrain, block=t.at(target), spec=mode==='place'?opts.placementSpec:null;
    if (mode==='place' && spec?.inPlaceMerge) {
      if (!block.loaded || block.fenced || block.isHazard ||
          block.name!==spec.block || block.properties?.type!==spec.existingSlabType) return;
      const i=1, sign=spec.existingSlabType==='bottom'?1:-1, n=[0,sign,0];
      if (opts.normal && (opts.normal.x!==0 || opts.normal.y!==sign || opts.normal.z!==0)) return;
      const local=spec.existingSlabType==='bottom'?[0,0,0,1,0.5,1]:[0,0.5,0,1,1,1];
      yield {i,sign,n,support:{x:target.x,y:target.y,z:target.z},shape:translated(local,target),multiBox:false};
      return;
    }
    const isPlaceCellEmpty=(b: any)=>b.loaded && !b.fenced && !b.isHazard &&
      (opts.allowReplaceable ? Boolean(b.isReplaceable ?? b.isAir) : Boolean(b.isAir)) &&
      !(spec?.kind==='torch' && (b.isWater || b.isLava));
    if (!block.loaded || (mode==='place' ? !isPlaceCellEmpty(block) : block.isAir)) return;
    const reqN=opts.normal;
    if (mode==='place') {
      const cells=placementCells(target,opts);
      if (!cells || cells.some(p=>!isPlaceCellEmpty(t.at(p)))) return;
      const kind=spec?.kind??opts.kind;
      for (const [i,sign] of faces) {
        const n=[0,0,0];n[i]=sign;
        if (reqN && (n[0]!==reqN.x || n[1]!==reqN.y || n[2]!==reqN.z)) continue;
        const support=xyz(coords(target).map((v,j)=>v-n[j]));
        if (spec?.allowSupport && !spec.allowSupport(target,support) ||
            opts.allowSupport && opts.allowSupport!==spec?.allowSupport && !opts.allowSupport(target,support) ||
            cells.some(p=>sameCell(p,support))) continue;
        const surface=t.at(support);
        const shapes=surface.isFullBlock ? [box] : surface.loaded && !surface.fenced && !surface.isHazard && !surface.isSoftCover &&
          !surface.isWaterVolume && !surface.isPointedDripstone && !surface.isReplaceable && surface.name!=='snow' && surface.shapes.length ? surface.shapes : [];
        for (const local of shapes) {
          const plane=local[i+(sign>0?3:0)];
          if (plane<0 || plane>1) continue; // Do not encode a cursor outside the clicked voxel.
          if (kind==='door' && !(i===1 && sign>0 && plane===1 && local[0]===0 && local[2]===0 &&
              local[3]===1 && local[5]===1)) continue;
          const bounded=local.map((v: any)=>inset(v,0,1));
          if ([0,1,2].some(j=>j!==i && bounded[j+3]<=bounded[j])) continue;
          yield {i,sign,n,support,shape:translated(bounded,support),multiBox:shapes.length>1};
        }
      }
    } else {
      const shapes=block.shapes.length?block.shapes:[box];
      for (const shape of shapes) for (const [i,sign] of faces) {
        const n=[0,0,0];n[i]=sign;
        if (reqN && (n[0]!==reqN.x || n[1]!==reqN.y || n[2]!==reqN.z)) continue;
        yield {i,sign,n,support:target,shape:translated(shape,target),multiBox:shapes.length>1};
      }
    }
  }
  hit(mode: any,pose: any,target: any,opts: Record<string, any>={}) {
    if (!pose?.feet || !Number.isFinite(pose.feet.y)) return null;
    const {feet,width=.6,height=1.8,eyeHeight=1.62}=pose, eye=offset(feet,0,eyeHeight,0);
    const reach=Math.min(opts.reach??cap[mode],cap[mode]);
    const envelope=opts.planning?pad:undefined;
    const placing=mode==='place', spec=placing ? opts.placementSpec : null;
    const clickHeight=placing ? opts.clickHeight??spec?.clickHeight : null;
    const delta=opts.delta??spec?.delta ?? null;
    const yawHint=placing ? opts.yawHint??spec?.yawHint : null;
    const pitchHint=placing ? opts.pitchHint??spec?.pitchHint : null;
    if (placing) {
      const cells=placementCells(target,opts);
      if (!cells || overlapsPlacement(this.terrain,{feet,width,height},cells,opts,envelope) ||
          clickHeight!=null && (!Number.isFinite(clickHeight) || clickHeight<0 || clickHeight>1) ||
          delta!=null && (!finitePoint(delta) || keys.some(k=>delta[k]<0 || delta[k]>1))) return null;
    } else if (delta!=null && (!finitePoint(delta) || keys.some(k=>delta[k]<0 || delta[k]>1))) {
      return null;
    }
    for (const s of this.surfaces(mode,target,opts)) {
      const {i,sign,n,support,shape,multiBox}=s, axes=[0,1,2].filter(j=>j!==i);
      const center=axes.map(j=>(shape[j]+shape[j+3])/2);
      const near=axes.map(j=>{
        // A live dig can use the edge of a face without the planning margin.
        const p=Math.min(mode==='dig' && !envelope ? eps : .05,(shape[j+3]-shape[j])/4);
        return inset(eye[keys[j]],shape[j]+p,shape[j+3]-p);
      });
      const specified=delta && offset(support,delta.x,delta.y,delta.z);
      const exact=opts.witness?.point??specified;
      const edgeStrips = mode === 'dig' || mode === 'use'
        ? [[0.12, 0.5], [0.88, 0.5], [0.5, 0.12], [0.5, 0.88], [0.12, 0.12], [0.88, 0.88], [0.12, 0.88], [0.88, 0.12]]
            .map(([u, v]) => axes.map((j, k) => shape[j] + [u, v][k] * (shape[j + 3] - shape[j])))
        : [];
      const points=exact?[axes.map(j=>exact[keys[j]])]:[center,near,
        ...[.25,.75].flatMap(u=>[.25,.75].map(v=>axes.map((j,k)=>shape[j]+[u,v][k]*(shape[j+3]-shape[j])))),
        ...edgeStrips];
      for (const pair of points) {
        const start: number[]=[]; start[i]=shape[i+(sign>0?3:0)]; axes.forEach((j,k)=>{start[j]=pair[k];});
        if (i!==1 && clickHeight!=null && !exact) start[1]=support.y+clickHeight;
        const point=xyz(start);
        if (axes.some(j=>start[j]<shape[j] || start[j]>shape[j+3]) ||
            i!==1 && clickHeight!=null && Math.abs(point.y-support.y-clickHeight)>eps ||
            specified && distance(point,specified)>eps ||
            opts.witness && (!sameCell(support,opts.witness.support) || !sameCell(xyz(n),opts.witness.normal) ||
              distance(point,opts.witness.point)>eps)) continue;
        if ((eye[keys[i]]-start[i])*sign<=eps+(envelope?.[keys[i]]??0)) continue;
        if (distance(eye,point)>Math.min(reach,opts.planning?(opts.planningReach??planningCap[mode]):reach)) continue;
        // The furthest corner of the stop box bounds the four horizontal
        // corners at both height limits; the swept ray below checks occlusion.
        if (envelope && Math.hypot(...keys.map(k=>Math.abs(eye[k]-point[k])+pad[k]))>reach) continue;
        const outside=xyz(start.map((v,j)=>v+n[j]*eps));
        if (opts.diagnosis) opts.diagnosis.inReach=true;
        if (!this.terrain.clearRay(eye,outside,envelope)) {
          if (opts.diagnosis) {
            const first=raycastFirstHit(this.terrain,eye,outside,{maxDist:reach});
            if (first && !sameCell(first.pos,support) && (!opts.diagnosis.first || first.t<opts.diagnosis.first.t))
              opts.diagnosis.first=first;
          }
          continue;
        }
        if (!envelope && (multiBox || delta!=null)) {
          const first=raycastFirstHit(this.terrain,eye,point,{maxDist:reach,extendToMaxDist:true});
          if (!first || !sameCell(first.pos,support) ||
              first.normal.x!==n[0] || first.normal.y!==n[1] || first.normal.z!==n[2]) continue;
        }
        const hit={support,point,face:point,normal:xyz(n),delta:xyz(start.map((v,j)=>v-support[keys[j]])),
          ...(Number.isFinite(yawHint) && {yawHint}),...(Number.isFinite(pitchHint) && {pitchHint})};
        if (placing && !spec?.inPlaceMerge && replacesSlab(this.terrain,spec?.block??opts.block,support,hit.normal,hit.delta)) continue;
        if (!opts.acceptHit || opts.acceptHit(hit)) return hit;
      }
    }
    return null;
  }
  entityDistance(pose: any,entity: any) {
    const eye=offset(pose.feet,0,pose.eyeHeight,0), pos=entity.position??entity.pos;
    const half=(entity.width??.6)/2, height=entity.height??1.8;
    const point={x:inset(eye.x,pos.x-half,pos.x+half),y:inset(eye.y,pos.y,pos.y+height),z:inset(eye.z,pos.z-half,pos.z+half)};
    return {distance:distance(eye,point),visible:this.terrain.clearRay(eye,point)};
  }
}
