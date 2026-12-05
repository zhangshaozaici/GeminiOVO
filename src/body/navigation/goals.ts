import { TerrainView, cell, key, offset, distance, hasCollisionOcclusion, pickupGap, withinPickupBox } from './terrain.js';
import { placementCells, STOP_XZ, STOP_Y, WorldGeometry } from './work-geometry.js';
import { footprintCorridor } from './corridor.js';
import { isWithinLeash } from '../autonomy-stack.js';
import { DEFAULT_MIN_Y, DEFAULT_WORLD_HEIGHT } from '../world-query/sphere-aabb.js';
import { getLoadedColumn } from '../world-query/section-index.js';

const center=(p: any)=>offset(p,.5,0,.5);
const gap=(v: any,lo: any,hi: any)=>Math.max(lo-v,v-hi,0);
const cubeDistance=(p: any,q: any)=>Math.hypot(gap(p.x,q.x,q.x+1),gap(p.y,q.y,q.y+1),gap(p.z,q.z,q.z+1));
const stanceMargin=STOP_XZ+.045*2.5;
const neverExcluded=()=>false;

function normalizeLivePose(livePose: any) {
  if (!livePose || typeof livePose!=='object') return null;
  if (livePose.position && Number.isFinite(livePose.position.x) && Number.isFinite(livePose.position.y) && Number.isFinite(livePose.position.z)) {
    return { entity: livePose, pos: livePose.position };
  }
  if (livePose.feet && Number.isFinite(livePose.feet.x) && Number.isFinite(livePose.feet.y) && Number.isFinite(livePose.feet.z)) {
    return {
      entity: { position: livePose.feet, width: livePose.width, height: livePose.height, eyeHeight: livePose.eyeHeight },
      pos: livePose.feet,
    };
  }
  if (Number.isFinite(livePose.x) && Number.isFinite(livePose.y) && Number.isFinite(livePose.z)) {
    return { entity: { position: livePose }, pos: livePose };
  }
  return null;
}

function edgeInside(edge: any,within: any) {
  if (edge.sequence?.length) return edge.sequence.every((e: any)=>edgeInside(e,within));
  if (!edge.from) return false;
  const points=[center(edge.from),edge.aim??center(edge)];
  if (edge.parkour) {
    const {takeoff,landing,runUpCells=[],runOutCells=[]}=edge.parkour;
    points.push(...[takeoff,landing,...runUpCells,...runOutCells].map(center));
  }
  if (edge.waterLanding?.outlet) points.push(center(edge.waterLanding.outlet));
  if (edge.motion==='lower_shaft' && edge.outlet) points.push(center(edge.outlet));
  if (edge.stairJump?.brake) points.push(edge.stairJump.brake);
  const bounds=(k: any)=>[Math.min(...points.map(p=>p[k])),Math.max(...points.map(p=>p[k]))];
  const xs=bounds('x'), ys=bounds('y'), zs=bounds('z');
  if (edge.parkour || edge.motion==='jump' || edge.motion==='settle')
    ys[1]=Math.max(ys[1],(edge.parkour?.takeoff.y??edge.from.y)+1.252);
  // A fall or step can reach one axis before the others. Bound the entire
  // swept path and brake, not just the graph's from/to labels.
  return xs.every(x=>ys.every(y=>zs.every(z=>within({x,y,z},stanceMargin))));
}

function withLeash(goal: any,leash: any) {
  if (!leash) return goal;
  if (!goal.isEnd) return new GoalSet({...goal,constraints:{...goal.constraints,leash}});
  const scope={...leash,pos:{...leash.pos}};
  if (![scope.pos.x,scope.pos.y,scope.pos.z,scope.radius].every(Number.isFinite) || scope.radius<=0)
    throw new RangeError('A navigation leash requires a finite anchor and positive radius');
  const within=(p: any,margin=0)=>scope.radius>=margin && isWithinLeash(p,scope,-margin);
  const planned=(p: any)=>within(center(p),stanceMargin);
  const targetValid=()=>goal.kind!=='engage' || !goal.directTarget || within(goal.directTarget());
  const isEnd=(p: any,t: any)=>planned(p) && targetValid() && goal.isEnd(p,t);
  const matches=(livePose: any,t: any)=>{
    const lp=normalizeLivePose(livePose);
    if (!lp || !within(lp.pos) || !targetValid()) return false;
    return goal.matches ? goal.matches(livePose,t) : (goal.atPose ? goal.atPose(lp.entity,cell(lp.pos),t) : goal.isEnd(cell(lp.pos),t));
  };
  const wrapped={...goal,leash:scope,isEnd,matches,
    anchors:goal.anchors ?? (()=>[]),
    editExcluded:goal.editExcluded ?? neverExcluded,
    allowsEdge:(e: any)=>(!goal.allowsEdge || goal.allowsEdge(e)) && edgeInside(e,within),
    atPose:(e: any,p: any,t: any)=>within(e.position) && targetValid() && (goal.atPose?goal.atPose(e,p,t):goal.isEnd(p,t)),
    ...((goal.valid || goal.kind==='engage') && {valid:()=>(!goal.valid || goal.valid()) && targetValid()}),
    ...(goal.snapshot && {snapshot:()=>withLeash(goal.snapshot(),scope)}),
  };
  if (goal.discreteTest===goal.isEnd) wrapped.discreteTest=isEnd;
  if (goal.coverage) wrapped.coverage=(p: any,t: any)=>planned(p) && targetValid()?goal.coverage(p,t):0;
  if (goal.baseCoverage===goal.coverage) wrapped.baseCoverage=wrapped.coverage;
  if (goal.goalIds) wrapped.goalIds=(p: any,t: any)=>planned(p) && targetValid()?goal.goalIds(p,t):[];
  if (goal.match) wrapped.match=(p: any,t: any)=>planned(p) && targetValid()?goal.match(p,t):{count:0,ids:[]};
  if (goal.matchSteps) wrapped.matchSteps=function*(p: any,t: any){if (planned(p) && targetValid()) yield* goal.matchSteps(p,t);};
  if (goal.liveIds) wrapped.liveIds=(e: any,p: any,t: any)=>within(e.position) && targetValid()?goal.liveIds(e,p,t):[];
  return wrapped;
}

// Any jointly covered face has to share the same horizontal eye envelope.
// Pairwise compatibility gives an inexpensive upper bound, including for a
// wide candidate set that cannot possibly be worked from one stance.
function faceCeiling(anchors: any) {
  let best=0;
  for (const a of anchors) {
    let count=0;
    for (const b of anchors)
      if (Math.hypot(a.x-b.x,a.z-b.z)<=a.radius+b.radius+1e-6) count++;
    best=Math.max(best,count);
  }
  return best;
}

function within(pos: any,radius=0,{leash}: Record<string, any>={}) {
  const point={x:pos.x,y:pos.y,z:pos.z}, target=cell(point);
  const measure=(p: any)=>distance(cell(p),target), centerMeasure=(p: any)=>distance(center(p),point);
  const pointInCell=(p: any,t: any)=>{
    if (centerMeasure(p)<=radius) return true;
    const c=center(p);
    const inCell={x:Math.max(p.x,Math.min(p.x+1,point.x)),y:p.y,z:Math.max(p.z,Math.min(p.z+1,point.z))};
    const d=distance(inCell,point);
    if (d>radius) return false;
    if (!t || typeof t.surfaceAt!=='function') return true;
    const dx=c.x-inCell.x, dz=c.z-inCell.z, h=Math.hypot(dx,dz);
    const step=h>0?Math.min(h,Math.max(0,radius-d-.01)):0;
    const probe=step>0?{x:inCell.x+dx/h*step,y:p.y,z:inCell.z+dz/h*step}:inCell;
    if (t.surfaceAt(p)===p.y) return footprintCorridor(t,c,inCell) || footprintCorridor(t,c,probe);
    return !t.obstacles(t.bodyBoxAt(inCell)).length || !t.obstacles(t.bodyBoxAt(probe)).length;
  };
  const isEnd=(p: any,t: any)=>radius===0||radius>=.75 ? (measure(p)<=0 || radius>0 && centerMeasure(p)<=radius) : pointInCell(p,t);
  const goal: Record<string, any>={
    kind:'point',point,target,radius,
    heuristic:(p: any)=>Math.max(0,(radius>0?Math.min(measure(p),centerMeasure(p)):measure(p))-radius),
    lowerBound:(p: any)=>{
      const d=cubeDistance(center(p),target);
      return radius>0?Math.min(d,Math.max(0,centerMeasure(p)-radius)):d;
    },
    anchors:()=>[{x:point.x,y:point.y,z:point.z,minY:point.y,maxY:point.y,radius}],
    wantHigherFor:(from: any)=>point.y>from.y+.5,
    wantLowerFor:(from: any)=>point.y<from.y-.5,
    editExcluded:neverExcluded,
    isEnd,
    matches:(livePose: any,t: any)=>{
      const lp=normalizeLivePose(livePose);
      if (!lp) return false;
      return radius>0 ? distance(lp.pos,point)<=radius : isEnd(cell(lp.pos),t);
    },
  };
  // Consumers sometimes override the discrete predicate (excavation).
  goal.discreteTest=goal.isEnd;
  if (radius>0) goal.atPose=(entity: any)=>distance(entity.position,point)<=radius;
  return withLeash(goal,leash);
}

export function preScreenWorkStances(
  targets: Array<{ x: number; y: number; z: number }>,
  mode: string,
  terrain: {
    at: (p: { x: number; y: number; z: number }) => { isWater?: boolean; isHazard?: boolean; [key: string]: unknown };
    surfaceAt?: (p: { x: number; y: number; z: number }) => number | null | undefined;
    hasBodyClearance?: (p: { x: number; y: number; z: number }, sy: number) => boolean;
    [key: string]: unknown;
  } | null,
  opts: { reach?: number; exclude?: Set<string>; [key: string]: unknown } = {},
) {
  if (!Array.isArray(targets) || !targets.length || !terrain || typeof terrain.at !== 'function') {
    return new Map();
  }
  const maxReach = opts.reach ?? (mode === 'dig' ? 4.5 : 4);
  const reach = Math.ceil(maxReach);
  const dyMin = Math.floor(-maxReach - 1.62);
  const dyMax = Math.ceil(maxReach - 0.62);
  const map = new Map();
  const seen = new Set();
  for (const ref of targets) {
    if (!ref || !Number.isFinite(ref.x) || !Number.isFinite(ref.y) || !Number.isFinite(ref.z)) continue;
    const rx = Math.floor(ref.x), ry = Math.floor(ref.y), rz = Math.floor(ref.z);
    for (let dx = -reach; dx <= reach; dx++) {
      for (let dz = -reach; dz <= reach; dz++) {
        if (dx * dx + dz * dz > reach * reach + 1) continue;
        for (let dy = dyMin; dy <= dyMax; dy++) {
          const sx = rx + dx, sy = ry + dy, sz = rz + dz;
          const k = `${sx},${sy},${sz}`;
          if (seen.has(k)) continue;
          seen.add(k);
          const p = { x: sx, y: sy, z: sz };
          if (opts.exclude?.has(k)) continue;
          const surf = terrain.surfaceAt?.(p);
          if (surf !== sy) continue;
          const bAt = terrain.at(p);
          if (bAt.isWater || bAt.isHazard) continue;
          if (!terrain.hasBodyClearance?.(p, sy)) continue;
          map.set(k, p);
        }
      }
    }
  }
  return map;
}

function reachFace(targets: any,mode: any,terrain: any,opts: Record<string, any>={}) {
  if (!targets.length) throw new RangeError('reachFace needs at least one target.');
  const maxReach=opts.reach??(mode==='dig'?4.5:4);
  const planReach=Math.min(maxReach,opts.planningReach??(mode==='dig'?4.25:4));
  const allowed=(target: any,t: any)=>!opts.accept || opts.accept(target,t.at(target));
  const entries=targets.map((ref: any,i: any)=>({ref,id:opts.ids?.[i]??key(ref)}));
  const possible=(p: any,t: any)=>{
    if (opts.exclude?.has(key(p))) return false;
    const grounded=t.surfaceAt(p)===p.y;
    const inWater=t.at(p).isWater;
    if (!grounded && !inWater && !t.at(p).isClimbable) return false;
    if (mode==='dig' && inWater && !grounded && opts.allowSubmergedDig!==true) {
      const eyeY=p.y+(opts.sneak===true?1.27:1.62);
      if (typeof t.breathable==='function' && !t.breathable({ x:p.x+.5, y:eyeY, z:p.z+.5 })) return false;
    }
    return true;
  };
  let preScreened = opts.preScreened instanceof Map
    ? opts.preScreened
    : targets.length > 1 && mode === 'dig' && opts.preScreen !== false && terrain && typeof terrain.surfaceAt === 'function'
      ? preScreenWorkStances(targets, mode, terrain, opts)
      : null;
  const preScreenRev = terrain?.worldQuery?.sectionRev ?? null;
  const invalidatePreScreen = () => { preScreened = null; };
  function* matchSteps(p: any,t=terrain) {
    if (!possible(p,t)) return;
    const revChanged = preScreenRev != null && t?.worldQuery?.sectionRev != null && t.worldQuery.sectionRev !== preScreenRev;
    if (preScreened && preScreened.size > 0 && !revChanged && !t?._hasEdits && t.surfaceAt(p) === p.y && !t.at(p).isWater && !preScreened.has(key(p))) {
      return;
    }
    const g=new WorldGeometry(t);
    for (const {ref,id} of entries) {
      yield distance(p,ref)<=maxReach+3 && allowed(ref,t) && g.plan(mode,p,ref,opts) ? {id} : null;
    }
  }
  const goalIds=(p: any,t?: any)=>[...matchSteps(p,t)].filter(Boolean).map((hit: any)=>hit.id);
  const liveIds=(entity: any,p: any,t=terrain)=>{
    if (opts.exclude?.has(key(p))) return [];
    const g=new WorldGeometry(t), pose=WorldGeometry.pose(entity,opts);
    return entries.filter(({ref}: any)=>allowed(ref,t) && g.ready(mode,pose,ref,opts)).map(({id}: any)=>id);
  };
  const coverage=(p: any,t?: any)=>goalIds(p,t).length;
  const eyeHeight=opts.sneak===true?1.27:1.62;
  const jumpLift=mode==='place' && opts.jump!==false?1.03:0;
  const sideReach=Math.sqrt(Math.max(0,planReach*planReach-.25));
  const minStandForSurface=(s: any)=>{
    if (s.i===1 && s.sign===1) return s.shape[4]-eyeHeight-jumpLift+1e-3;
    if (s.i===1 && s.sign===-1) return s.shape[1]-eyeHeight-jumpLift-planReach;
    const clickY=mode==='place' && opts.clickHeight!=null ? s.support.y+opts.clickHeight : s.shape[1];
    return clickY-eyeHeight-jumpLift-sideReach;
  };
  const targetBox=(ref: any,t=terrain)=>{
    let x0=Infinity,y0=Infinity,z0=Infinity,x1=-Infinity,y1=-Infinity,z1=-Infinity;
    const expand=(s: any)=>{
      if (s[0]<x0) x0=s[0]; if (s[1]<y0) y0=s[1]; if (s[2]<z0) z0=s[2];
      if (s[3]>x1) x1=s[3]; if (s[4]>y1) y1=s[4]; if (s[5]>z1) z1=s[5];
    };
    if (mode==='place') expand([ref.x,ref.y,ref.z,ref.x+1,ref.y+1,ref.z+1]);
    if (t && typeof t.at==='function') {
      const g=new WorldGeometry(t);
      for (const {shape} of g.surfaces(mode,ref,opts)) expand(shape);
    }
    return x0===Infinity ? [ref.x,ref.y,ref.z,ref.x+1,ref.y+1,ref.z+1] : [x0,y0,z0,x1,y1,z1];
  };
  const targetBoxes=targets.map((ref: any)=>targetBox(ref));
  const anchorCache = new WeakMap<object, { anchors: Array<{ x: number; y: number; z: number; minY: number; maxY: number; radius: number; minStandY: number }>; maxMinStandY: number }>();
  const computeAnchorInfo = (t: typeof terrain) => {
    let anchors: Array<{ x: number; y: number; z: number; minY: number; maxY: number; radius: number; minStandY: number }>;
    if (!t || typeof t.at !== 'function') {
      anchors = targets.map((ref: { x: number; y: number; z: number }, i: number) => {
        const box = targetBoxes[i];
        return {
          x: ref.x + .5, y: (box[1] + box[4]) / 2, z: ref.z + .5, minY: box[1], maxY: box[4], radius: maxReach,
          minStandY: box[1] - eyeHeight - jumpLift - planReach,
        };
      });
    } else {
      const g = new WorldGeometry(t);
      anchors = [];
      for (const { ref } of entries) {
        if (!t.at(ref).loaded || !allowed(ref, t)) continue;
        let extent = -1, minY = Infinity, maxY = -Infinity, minStandAll = Infinity, minStandOpen = Infinity;
        for (const s of g.surfaces(mode, ref, opts)) {
          const { shape, n } = s;
          extent = Math.max(extent, Math.hypot(
            Math.max(Math.abs(shape[0] - ref.x - .5), Math.abs(shape[3] - ref.x - .5)),
            Math.max(Math.abs(shape[2] - ref.z - .5), Math.abs(shape[5] - ref.z - .5))));
          if (shape[1] < minY) minY = shape[1];
          if (shape[4] > maxY) maxY = shape[4];
          const standY = minStandForSurface(s);
          if (standY < minStandAll) minStandAll = standY;
          if (mode === 'place' || !hasCollisionOcclusion(t, ref, { x: n[0], y: n[1], z: n[2] })) {
            if (standY < minStandOpen) minStandOpen = standY;
          }
        }
        if (extent >= 0) {
          anchors.push({
            x: ref.x + .5, y: (minY + maxY) / 2, z: ref.z + .5, minY, maxY, radius: maxReach + extent,
            minStandY: minStandOpen < Infinity ? minStandOpen : minStandAll,
          });
        }
      }
    }
    let maxMinStandY = -Infinity;
    for (let i = 0; i < anchors.length; i++) {
      if (anchors[i].minStandY > maxMinStandY) maxMinStandY = anchors[i].minStandY;
    }
    return { anchors, maxMinStandY };
  };
  const getAnchorInfo = (t = terrain) => {
    if (t && typeof t === 'object') {
      let cached = anchorCache.get(t);
      if (!cached) {
        cached = computeAnchorInfo(t);
        anchorCache.set(t, cached);
      }
      return cached;
    }
    return computeAnchorInfo(t);
  };
  const faceAnchors = (t = terrain) => getAnchorInfo(t).anchors;
  // Precompute static face occlusion once per target so lowerBound stays strictly O(1).
  const targetOccluded = targets.map((ref: any) => {
    if (mode !== 'dig' || !terrain || typeof terrain.at !== 'function') return false;
    const g = new WorldGeometry(terrain);
    const surfs = [...g.surfaces(mode, ref, opts)];
    if (!surfs.length) return true;
    return surfs.every(({ n }: any) => hasCollisionOcclusion(terrain, ref, { x: n[0], y: n[1], z: n[2] }));
  });
  // Distance from the feasible eye envelope to the nearest target AABB minus
  // maxReach gives an exact admissible lower bound without a dead zone.
  const eyeBoxDistance=(p: any,box: any)=>{
    const x=p.x+.5, z=p.z+.5, yLo=p.y+eyeHeight, yHi=yLo+jumpLift;
    return Math.hypot(gap(x,box[0],box[3]),Math.max(box[1]-yHi,yLo-box[4],0),gap(z,box[2],box[5]));
  };
  const OCCLUDED_WALL_LOWER_BOUND = 1.2;
  const lowerBound=(p: any)=>{
    let bestLb = Infinity;
    let bestIdx = 0;
    for (let i = 0; i < targetBoxes.length; i++) {
      const d = Math.max(0, eyeBoxDistance(p, targetBoxes[i]) - maxReach);
      if (d < bestLb) { bestLb = d; bestIdx = i; }
    }
    if (bestLb <= 0 && targetOccluded[bestIdx] && !(p.changes?.size > 0)) {
      return OCCLUDED_WALL_LOWER_BOUND;
    }
    return bestLb;
  };
  const workCells=mode==='place'?targets.flatMap((p: any)=>placementCells(p,opts)??[p]):targets;
  const excludedKeys=new Set(workCells.map((p: any)=>key(cell(p))));
  const editExcluded=(p: any)=>Boolean(p && excludedKeys.has(key(cell(p))));
  const anchors=(view=terrain)=>faceAnchors(view??terrain);
  const wantHigherFor=(from: any,view=terrain)=>{
    const cached=getAnchorInfo(view??terrain);
    if (cached.anchors.length) return cached.maxMinStandY>from.y;
    return targetBoxes.some((box: any)=>box[1]-eyeHeight-jumpLift-planReach>from.y);
  };
  const wantLowerFor=(from: any)=>{
    return targetBoxes.some((box: any)=>box[4] < from.y - 0.5);
  };
  const matches=(livePose: any,view=terrain)=>{
    const lp=normalizeLivePose(livePose);
    return Boolean(lp && liveIds(lp.entity,cell(lp.pos),view??terrain).length>0);
  };
  return withLeash({kind:'face',targets,coverage,baseCoverage:coverage,goalIds,liveIds,matchSteps,maxCoverage:targets.length,
    ...(opts.selection && {selection:opts.selection}),
    faceAnchors,anchors,wantHigherFor,wantLowerFor,upperBound:(t: any)=>faceCeiling(faceAnchors(t)),
    isEnd:(p: any)=>coverage(p)>0, atPose:(entity: any,p: any)=>liveIds(entity,p).length>0, matches,
    editExcluded, invalidatePreScreen, ...(opts.forbidsEdit && {forbidsEdit:opts.forbidsEdit}),
    heuristic:lowerBound,lowerBound,
    snapshot:()=>reachFace(targets,mode,terrain,preScreened ? opts : { ...opts, preScreen:false, preScreened:null })},opts.leash);
}

// "Near" names an interaction cell; exact "to" continues to name feet.
function approach(target: any,range: any,terrain: any) {
  const block=terrain.at(target);
  if (!range || !block.loaded || block.isWater || block.isLava) return within(target,range);
  if (block.isAir) {
    const placement=reachFace([target],'place',terrain,{reach:range,selection:'first'});
    return range>=2.2 && placement.faceAnchors(terrain).length ? placement : within(target,range);
  }
  return reachFace([target],'use',terrain,{reach:range,selection:'first'});
}

function shore(pos: any,radius: any,dry: any) {
  const goal=within(pos,radius);
  const accepts=(p: any,t: any,eyeHeight=1.62)=>t.breathable(offset(p,0,eyeHeight,0)) &&
    (!dry || !t.at(p).isWater && t.surfaceAt(cell(p))===p.y);
  const isEnd=(p: any,t: any)=>goal.isEnd(p,t) && accepts(center(p),t);
  const matches=(pose: any,t: any)=>{
    const live=normalizeLivePose(pose);
    return Boolean(live && goal.matches(pose,t) && accepts(live.pos,t,live.entity.eyeHeight) &&
      (!dry || live.entity.onGround!==false));
  };
  return {...goal,intent:dry?'dry_shore':'breathing',isEnd,discreteTest:isEnd,matches,
    atPose:(entity: any,_p: any,t: any)=>matches(entity,t)};
}

const entityPosition=(e: any)=>e?.position??e?.pos;
const frozenEntity=(e: any)=>e && {...e,position:entityPosition(e) && {...entityPosition(e)}};
function entityBand(read: any,terrain: any,{min=0,max=3,visible=true,combat,leash}: Record<string, any>={}) {
  const isCombat=combat ?? Boolean(visible);
  const current=()=>{const e=read();return e?.isValid!==false && entityPosition(e) ? e : null;};
  const measure=(pose: any,t: any)=>{const e=current();return e && new WorldGeometry(t).entityDistance(pose,e);};
  const within=(v: any)=>!!v && v.distance>=min && v.distance<=max && (!visible || v.visible);
  const lowerBound=(p: any)=>{
    const e=current(), q=entityPosition(e);
    if (!q) return 0;
    const eye=offset(center(p),0,1.62,0), half=(e.width??.6)/2;
    const d=Math.hypot(gap(eye.x,q.x-half,q.x+half),gap(eye.y,q.y,q.y+(e.height??1.8)),gap(eye.z,q.z-half,q.z+half));
    return Math.max(min-d,d-max,0);
  };
  const anchors=()=>{
    const e=current(), q=entityPosition(e);
    return q ? [{x:q.x,y:q.y,z:q.z,minY:q.y,maxY:q.y+(e.height??1.8),radius:max}] : [];
  };
  const atPose=(e: any,_p: any,t=terrain)=>within(measure(WorldGeometry.pose(e),t));
  return withLeash({kind:'engage',combat:isCombat,valid:()=>!!current(),directTarget:()=>entityPosition(current()),
    isEnd:(p: any,t=terrain)=>within(measure({feet:center(p),eyeHeight:1.62},t)),
    atPose,
    matches:(livePose: any,t=terrain)=>{
      const lp=normalizeLivePose(livePose);
      return Boolean(lp && within(measure(WorldGeometry.pose(lp.entity),t)));
    },
    anchors,
    wantHigherFor:(from: any)=>{
      const e=current(), q=entityPosition(e);
      return Boolean(q && q.y>from.y+.5);
    },
    wantLowerFor:(from: any)=>{
      const e=current(), q=entityPosition(e);
      return Boolean(q && q.y<from.y-.5);
    },
    editExcluded:neverExcluded,
    heuristic:lowerBound,lowerBound,
    snapshot:()=>{const e=frozenEntity(current());return entityBand(()=>e,terrain,{min,max,visible,combat:isCombat});}},leash);
}

function normalizeThreatOrigin(o: any) {
  if (!o) return null;
  const p=entityPosition(o)??o;
  if (!p || ![p.x,p.y,p.z].every(Number.isFinite)) return null;
  const eyeHeight=o.eyeHeight ?? (o.height!=null ? Math.min(1.62,o.height*.85) : 1.62);
  return {
    x:p.x,y:p.y,z:p.z,
    eye:o.eye ? {...o.eye} : offset(p,0,eyeHeight,0),
  };
}

function retreatFrom(read: any,radius: any,opts: Record<string, any>={}) {
  const {leash}=opts;
  const defaultTerrain=opts.terrain??opts.view??null;
  const target=()=>{const e=read();return e ? entityPosition(e)??e : null;};
  const measure=(p: any)=>{const e=target();return e ? distance(p,e) : Infinity;};
  const lowerBound=(p: any)=>Math.max(0,radius-measure(center(p)));
  const rawOrigins=opts.rangedOrigins ?? opts.threatOrigins ?? opts.threats ?? opts.occludeFrom ?? null;
  const hasCoverTargets=Boolean(rawOrigins || opts.preferCover || opts.cover || opts.ranged);
  const resolveOrigins=()=>{
    if (rawOrigins) {
      const list=typeof rawOrigins==='function'?rawOrigins():rawOrigins;
      return (Array.isArray(list)?list:[list]).map(normalizeThreatOrigin).filter(Boolean);
    }
    if (opts.preferCover || opts.cover || opts.ranged) {
      const t=target();
      return t ? [normalizeThreatOrigin(t)].filter(Boolean) : [];
    }
    return [];
  };
  const eyeForPose=(poseOrStance: any)=>{
    if (!poseOrStance) return null;
    if (poseOrStance.position || poseOrStance.feet) {
      const feet=poseOrStance.position??poseOrStance.feet;
      return offset(feet,0,poseOrStance.eyeHeight??1.62,0);
    }
    return offset(center(poseOrStance),0,1.62,0);
  };
  const occludedCount=(poseOrStance: any,t=defaultTerrain)=>{
    if (!t || typeof t.clearRay!=='function') return 0;
    const playerEye=eyeForPose(poseOrStance), origins=resolveOrigins();
    if (!playerEye || !origins.length) return 0;
    let count=0;
    for (const o of origins) if (!t.clearRay(o!.eye,playerEye)) count++;
    return count;
  };
  const isOccluded=(poseOrStance: any,t=defaultTerrain)=>{
    const origins=resolveOrigins();
    return origins.length>0 && occludedCount(poseOrStance,t)===origins.length;
  };
  const coverScore=(poseOrStance: any,t=defaultTerrain)=>{
    const origins=resolveOrigins();
    return origins.length ? occludedCount(poseOrStance,t)/origins.length : 0;
  };
  const enoughSeparation=(feet: any,pose: any,t: any)=>{
    const separation=measure(feet);
    return separation>=radius && (!opts.requireCover && separation>=(opts.exposedRadius??radius) || isOccluded(pose,t));
  };
  const isEnd=(p: any,t=defaultTerrain)=>enoughSeparation(center(p),p,t);
  const atPose=(e: any,_p: any,t=defaultTerrain)=>enoughSeparation(e.position,e,t);
  const goalIds=(p: any,t=defaultTerrain)=>{
    if (!isEnd(p,t)) return [];
    if (!hasCoverTargets) return ['retreat'];
    const n=occludedCount(p,t), ids=['retreat'];
    for (let i=0;i<n;i++) ids.push(`cover_${i}`);
    return ids;
  };
  const coverage=(p: any,t=defaultTerrain)=>{
    if (!isEnd(p,t)) return 0;
    return hasCoverTargets ? 1+occludedCount(p,t) : 1;
  };
  const upperBound=()=>hasCoverTargets ? 1+Math.max(1,resolveOrigins().length) : 1;
  return withLeash({kind:'retreat',requireCover:Boolean(opts.requireCover),directTarget:target,heuristic:lowerBound,lowerBound,
    revisionKey:()=>resolveOrigins().map(o=>o!.eye),
    anchors:()=>{const q=target();return q?[{x:q.x,y:q.y,z:q.z,minY:q.y,maxY:q.y,radius,away:true}]:[];},
    wantHigherFor:()=>false,
    editExcluded:neverExcluded,
    isEnd, atPose,
    matches:(livePose: any,t=defaultTerrain)=>{
      const lp=normalizeLivePose(livePose);
      return Boolean(lp && enoughSeparation(lp.pos,lp.entity,t));
    },
    ...(hasCoverTargets && {
      selection:'work_local',
      workExtraMs:opts.coverBudgetMs??1200,
      maxCoverage:upperBound(),
      prefersCover:()=>true,
      coverScore,
      isOccluded,
      coverage,
      baseCoverage:coverage,
      goalIds,
      upperBound,
    }),
    snapshot:()=>{
      const q=target(), p=q&&{...q};
      const frozenOrigins=hasCoverTargets ? resolveOrigins() : null;
      const snapOpts=hasCoverTargets
        ? {...opts,leash:undefined,rangedOrigins:frozenOrigins,threatOrigins:undefined,threats:undefined,occludeFrom:undefined}
        : {};
      return retreatFrom(()=>p,radius,snapOpts);
    }},leash);
}

const clampedPickupEdge=(p: any,q: any)=>({
  x:Math.max(p.x+.3,Math.min(p.x+.7,q.x)),
  y:p.y,
  z:Math.max(p.z+.3,Math.min(p.z+.7,q.z)),
});

function trackedPickup(read: any,constraints: Record<string, any>={}) {
  const current=()=>{
    const e=read(), p=entityPosition(e)??e;
    return e?.isValid!==false && p && [p.x,p.y,p.z].every(Number.isFinite)?p:null;
  };
  const distanceTo=(p: any)=>{const q=current();return q?pickupGap(p,q):null;};
  const lowerBound=(p: any)=>{
    const q=current();
    if (!q) return 0;
    return withinPickupBox(center(p),q) ? 0 : pickupGap(clampedPickupEdge(p,q),q);
  };
  const atPose=(e: any)=>{const q=current();return !!q && withinPickupBox(e.position,q,e.width,e.height);};
  return {kind:'pickup',valid:()=>!!current(),directTarget:current,constraints,distanceTo,
    anchors:()=>{const q=current();return q?[{x:q.x,y:q.y,z:q.z,minY:q.y,maxY:q.y,radius:1}]:[];},
    wantHigherFor:(from: any)=>{const q=current();return Boolean(q && q.y>from.y+.5);},
    wantLowerFor:(from: any)=>{const q=current();return Boolean(q && q.y<from.y-.5);},
    editExcluded:neverExcluded,
    atPose,
    matches:(livePose: any)=>{
      const lp=normalizeLivePose(livePose);
      return Boolean(lp && atPose(lp.entity));
    },
    isEnd:(p: any,t: any)=>{
      const q=current();
      if (!q) return false;
      if (withinPickupBox(center(p),q)) return true;
      const edge=clampedPickupEdge(p,q);
      return withinPickupBox(edge,q,.44,1.8) && (!t || (t.surfaceAt(p)===p.y
        ? footprintCorridor(t,center(p),edge)
        : !t.obstacles(t.bodyBoxAt(edge)).length));
    },
    lowerBound,heuristic:lowerBound,
    snapshot:()=>{const live=current(), q=live && {...live};return trackedPickup(()=>q,constraints);}};
}

function work({op,targets,reach}: any,route: any) {
  const validTargets=(Array.isArray(targets)?targets:[])
    .filter(p=>p && typeof p==='object' && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z));
  return new GoalSet({kind:'face',selection:'work_local',route,
    targets:validTargets.map(p=>{const ref=cell(p);return {id:key(ref),ref};}),
    constraints:{mode:op,reach,accept:(_p: any,b: any)=>b.loaded && !b.fenced &&
      (op!=='dig' || b.diggable && !b.isHazard && !b.isWater)}});
}

function dryStance(p: any,t: any) {
  return (!p.medium || p.medium==='ground') && t.surfaceAt(p)===p.y &&
    footprintCorridor(t,center(p),center(p));
}

function worldTop(t: any) {
  const game=t.source?.game ?? t.source?.session?.bot?.game;
  return (game?.minY??DEFAULT_MIN_Y)+(game?.height??DEFAULT_WORLD_HEIGHT);
}

const skyPasses=(b: any)=>b.loaded && !b.fenced && !b.isWater && !b.isHazard && !b.shapes.length;
function getSkyColumnMap(t: any, caches?: WeakMap<object, Map<string, number>>) {
  if (!caches || !t || typeof t !== 'object' || t._isCachedSnapshot !== true || t._hasEdits) return null;
  let map = caches.get(t);
  if (!map) {
    map = new Map<string, number>();
    caches.set(t, map);
  }
  return map;
}
function hasFencePredicates(t: Record<string, unknown>) {
  return Boolean(
    t.isCellUncertain ||
    t.isNavBlockedFn ||
    t.isWriteFencedFn ||
    t.isNavBlocked !== TerrainView.prototype.isNavBlocked ||
    t.isWriteFenced !== TerrainView.prototype.isWriteFenced
  );
}
function columnTopSolidY(x: number, z: number, t: any, caches?: WeakMap<object, Map<string, number>>) {
  const k = `${x},${z}`;
  const cache = getSkyColumnMap(t, caches);
  if (cache?.has(k)) return cache.get(k)!;
  const top = worldTop(t);
  let highest = -Infinity;
  let cacheable = true;
  const world = (!t._hasEdits && typeof t._getWorld === 'function' && !hasFencePredicates(t)) ? t._getWorld() : null;
  const col = world ? getLoadedColumn(world, x >> 4, z >> 4) : null;
  if (col && Array.isArray(col.sections)) {
    const colMinY = col.minY ?? DEFAULT_MIN_Y;
    const colTop = colMinY + (col.worldHeight ?? DEFAULT_WORLD_HEIGHT);
    const minSec = Math.floor(colMinY / 16);
    let y = top - 1;
    while (y >= -64) {
      if (y >= colMinY && y < colTop) {
        const secBaseY = y & ~15;
        const sec = col.sections[(y >> 4) - minSec];
        if (
          sec == null ||
          (sec.data && !sec.data.palette && Object.hasOwn(sec.data, 'value') &&
            (sec.data.value === 0 || t.describe({ stateId: sec.data.value }).isAir))
        ) {
          y = secBaseY - 1;
          continue;
        }
        const floorY = Math.max(-64, secBaseY);
        for (; y >= floorY; y--) {
          const b = t.at({ x, y, z });
          if (!b.loaded || b.fenced) { highest = top; cacheable = false; y = -65; break; }
          if (!skyPasses(b)) { highest = y; y = -65; break; }
        }
        continue;
      }
      const b = t.at({ x, y, z });
      if (!b.loaded || b.fenced) { highest = top; cacheable = false; break; }
      if (!skyPasses(b)) { highest = y; break; }
      y--;
    }
  } else {
    // Scan downward from top until the first non-sky block (or unloaded/fenced boundary).
    for (let y = top - 1; y >= -64; y--) {
      const b = t.at({ x, y, z });
      if (!b.loaded || b.fenced) { highest = top; cacheable = false; break; }
      if (!skyPasses(b)) { highest = y; break; }
    }
  }
  if (cache && cacheable) cache.set(k, highest);
  return highest;
}
function openSky(p: any, t: any, caches?: WeakMap<object, Map<string, number>>) {
  const head = Math.floor(p.y + 1.62);
  if (getSkyColumnMap(t, caches)) {
    const highest = columnTopSolidY(Math.floor(p.x), Math.floor(p.z), t, caches);
    return highest < head;
  }
  const top = worldTop(t);
  for (let y = head; y < top; y++) if (!skyPasses(t.at({ ...p, y }))) return false;
  return true;
}

function journeyGoal(kind: any,spec: any) {
  const {y,range=1.5}=spec;
  const near=kind==='level'?spec.near:kind==='overland'?spec:null;
  const overland=kind==='overland', surface=kind==='surface';
  const minY=spec.minY??56;
  const skyCache = new WeakMap<object, Map<string, number>>();
  const horizontal=(p: any)=>near?Math.max(0,Math.hypot(p.x-near.x,p.z-near.z)-range):0;
  const yGap=(p: any)=>Number.isFinite(y)?Math.max(0,Math.abs(p.y-y)-.1):0;
  const distanceTo=(p: any)=>Math.hypot(horizontal(p),surface&&spec.minY!==undefined?Math.max(0,minY-p.y):yGap(p));
  const lowerBound=(p: any)=>distanceTo(center(p));
  const horizontalMatch=(feet: any)=>!near || (range===0?Math.floor(feet.x)===Math.floor(near.x) && Math.floor(feet.z)===Math.floor(near.z):
    horizontal(feet)<=1e-6);
  const finishPoint=near && ((p: any)=>({x:Math.max(p.x+.001,Math.min(p.x+.999,near.x)),y:p.y,
    z:Math.max(p.z+.001,Math.min(p.z+.999,near.z))}));
  const matches=(p: any,t: any,feet: any)=>horizontalMatch(feet) && yGap(p)<=1e-6 && dryStance(p,t) &&
    !(surface && (t?.bot?.game?.dimension === 'the_nether' || t?.bot?.game?.dimension === 'minecraft:the_nether')) &&
    (!surface || spec.minY===undefined || p.y>=minY) &&
    (!(surface || overland) || openSky(p,t,skyCache));
  const guideY=(p: any,t: any)=>{
    if (overland && !Number.isFinite(y) && near && t && typeof t.at === 'function') {
      const highest = columnTopSolidY(Math.floor(near.x), Math.floor(near.z), t, skyCache);
      if (Number.isFinite(highest) && highest > -64 && highest < worldTop(t)) return highest + 1;
      const hereHigh = columnTopSolidY(Math.floor(p.x), Math.floor(p.z), t, skyCache);
      if (Number.isFinite(hereHigh) && hereHigh > -64 && hereHigh < worldTop(t)) return Math.max(minY, hereHigh + 1);
      return p.y;
    }
    if (!surface) return y;
    const head=Math.floor(p.y+1.62);
    const px=Math.floor(p.x), pz=Math.floor(p.z);
    const top=worldTop(t);
    const samples: number[]=[];
    for (const [dx, dz] of [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
      const h = columnTopSolidY(px + dx, pz + dz, t, skyCache);
      if (Number.isFinite(h) && h >= head && h < top) samples.push(h);
    }
    if (samples.length) {
      samples.sort((a, b) => a - b);
      const chosen = samples[Math.floor((samples.length - 1) / 2)];
      return Math.max(minY, chosen + 1);
    }
    return Math.max(minY,p.y);
  };
  return {kind,journeySpec:spec,lowerBound,heuristic:lowerBound,distanceTo,guideY,
    ...(near && {range,finishPoint}),
    ...(Number.isFinite(y) && near && {point:{x:near.x,y,z:near.z}}),
    wantHigherFor:(p: any)=>surface || Number.isFinite(y) && p.y<y-.1,
    wantLowerFor:(p: any)=>kind==='level' && p.y>y+.1,
    isEnd:(p: any,t: any)=>{
      if (matches(p,t,center(p))) return true;
      const stop=range>0 && finishPoint?.(p);
      return Boolean(stop && matches(p,t,stop) && footprintCorridor(t,center(p),stop));
    },
    atPose:(e: any,p: any,t: any)=>e.onGround!==false && Math.abs(e.position.y-p.y)<=STOP_Y &&
      matches(p,t,e.position) && footprintCorridor(t,{...e.position,y:p.y},{...e.position,y:p.y}),
  };
}

export const Goals=Object.freeze({
  stand:(p: any,opts?: any)=>within(p,0,opts),within,reachFace,approach,withLeash,work,
  surface:(spec: any={})=>journeyGoal('surface',spec===true?{}:spec),
  level:(spec: any)=>journeyGoal('level',spec),overland:(spec: any)=>journeyGoal('overland',spec),
  dryShore:(p: any,r=0)=>shore(p,r,true),breathing:(p: any,r=0)=>shore(p,r,false),
  pickup:(p: any,constraints?: any)=>trackedPickup(typeof p==='function'?p:()=>p,constraints),
  entityBand,retreatFrom,coverFrom:(read: any,radius: any,opts?: any)=>retreatFrom(read,radius,{...opts,preferCover:true,requireCover:true}),
  away:(p: any,radius: any,opts?: any)=>retreatFrom(()=>p,radius,opts),
  escape:(hazard: any)=>({escape:hazard,isEnd:()=>false,heuristic:()=>0,lowerBound:()=>0,anchors:()=>[],
    matches:()=>false,editExcluded:neverExcluded,wantHigherFor:()=>false}),
});

export class GoalSet {
  kind: any;
  targets: any;
  selection: any;
  route: any;
  constraints: any;
  constructor({kind,targets,selection='first',route,constraints={}}: Record<string, any>) {
    if (!['point','face','pickup','engage','retreat'].includes(kind) ||
        !['first','work_local','max_coverage'].includes(selection) || !targets?.length)
      throw new TypeError('Invalid navigation GoalSet');
    Object.assign(this,{kind,targets,selection,route,constraints});
  }
}

function compileSet(value: any,terrain: any) {
  const set=value instanceof GoalSet?value:new GoalSet(value);
  // Batch preScreenWorkStances once across all face targets before building per-target goals.
  let batchPreScreened: any = null;
  if (set.kind === 'face' && set.targets.length > 1 && (set.constraints?.mode ?? 'dig') === 'dig' &&
      set.constraints?.preScreen !== false && terrain && typeof terrain.surfaceAt === 'function') {
    const allRefs = set.targets
      .map(({ ref }: any) => {
        const v = typeof ref === 'function' ? ref() : ref;
        return entityPosition(v) ?? v;
      })
      .filter(Boolean);
    batchPreScreened = preScreenWorkStances(allRefs, 'dig', terrain, set.constraints);
  }
  const entries=set.targets.map(({id,ref,geometry={}}: any)=>{
    const opts={...set.constraints,...geometry}, at=typeof ref==='function'?ref:()=>ref;
    const pos=(e: any)=>entityPosition(e)??e;
    let goal;
    if (set.kind==='face') goal=reachFace([pos(at())],opts.mode??'dig',terrain,{...opts,ids:[id],...(batchPreScreened && { preScreened: batchPreScreened })});
    else if (set.kind==='engage') goal=entityBand(at,terrain,opts);
    else if (set.kind==='retreat') goal=retreatFrom(at,opts.distance??opts.radius??8,opts);
    else if (set.kind==='pickup') goal=withLeash(trackedPickup(at,opts),opts.leash);
    else goal=within(pos(at()),opts.radius??0,opts);
    if (opts.leash!==set.constraints.leash) goal=withLeash(goal,set.constraints.leash);
    return {id,goal};
  });
  const combine=(list: any)=>{
    const hasForbids=Boolean(set.constraints.forbidsEdit || list.some(({goal:g}: any)=>g.forbidsEdit));
    const forbidsEdit=hasForbids ? (p: any)=>Boolean(set.constraints.forbidsEdit?.(p) || list.some(({goal:g}: any)=>g.forbidsEdit?.(p))) : undefined;
    const singleCoverRetreat=set.kind==='retreat' && list.length===1 && list[0].goal.prefersCover?.();
    if (singleCoverRetreat) {
      const g=list[0].goal;
      return {...g,kind:set.kind,constraints:set.constraints,
        ...(forbidsEdit && {forbidsEdit}),
        directTargets:()=>list.map(({goal}: any)=>goal.directTarget?.()).filter(Boolean),
        snapshot:()=>combine(list.map(({id,goal}: any)=>({id,goal:goal.snapshot?.()??goal}))),
      };
    }
    function* matchSteps(p: any,t: any) {
      for (const {id,goal:g} of list) {
        yield (g.coverage?g.coverage(p,t)>0:g.isEnd(p,t)) ? {id} : null;
      }
    }
    const covered=(p: any,t: any)=>[...matchSteps(p,t)].filter(Boolean).map((hit: any)=>hit.id);
    const liveIds=(e: any,p: any,t: any)=>list.filter(({goal:g}: any)=>g.atPose?g.atPose(e,p,t):g.isEnd(p,t)).map((q: any)=>q.id);
    const lowerBound=(p: any)=>{
      let best=Infinity;
      for (let i=0;i<list.length;i++) {
        const d=list[i].goal.lowerBound(p);
        if (d<best) best=d;
      }
      return best;
    };
    const limits=list.map(({goal:g}: any)=>g.allowsEdge).filter(Boolean);
    return {kind:set.kind,selection:set.selection,constraints:set.constraints,maxCoverage:list.length,
      targets:list.flatMap(({goal:g}: any)=>g.targets ?? (g.point ? [g.point] : [])),
      ...(set.kind==='engage' && {combat:list.some(({goal:g}: any)=>g.combat!==false)}),
      ...(limits.length && {allowsEdge:(edge: any)=>limits.every((test: any)=>test(edge))}),
      lowerBound,heuristic:lowerBound,matchSteps,match:(p: any,t: any)=>{const ids=covered(p,t);return {ids,count:ids.length};},liveIds,
      isEnd:(p: any,t: any)=>covered(p,t).length>0,atPose:(e: any,p: any,t: any)=>liveIds(e,p,t).length>0,
      matches:(livePose: any,t=terrain)=>list.some(({goal:g}: any)=>g.matches?g.matches(livePose,t):false),
      anchors:(view=terrain)=>list.flatMap(({goal:g}: any)=>g.anchors?g.anchors(view):[]),
      wantHigherFor:(from: any,view=terrain)=>list.some(({goal:g}: any)=>g.wantHigherFor?.(from,view)),
      wantLowerFor:(from: any,view=terrain)=>list.some(({goal:g}: any)=>g.wantLowerFor?.(from,view)),
      editExcluded:(p: any)=>list.some(({goal:g}: any)=>g.editExcluded?.(p)),
      invalidatePreScreen:()=>{ for (const {goal:g} of list) g.invalidatePreScreen?.(); },
      directTargets:()=>list.map(({goal:g}: any)=>g.directTarget?.()).filter(Boolean),
      valid:()=>list.some(({goal:g}: any)=>!g.valid || g.valid()),
      point:list.length===1?list[0].goal.point:undefined,radius:list.length===1?list[0].goal.radius:undefined,
      distanceTo:list.length===1?list[0].goal.distanceTo:undefined,
      upperBound:(t: any)=>set.kind==='face' ? faceCeiling(list.flatMap(({goal:g}: any)=>g.faceAnchors(t))) : list.length,
      ...(forbidsEdit && {forbidsEdit}),
      snapshot:()=>combine(list.map(({id,goal}: any)=>({id,goal:goal.snapshot?.()??goal}))),
    };
  };
  return combine(entries);
}

export function navigationGoal(value: any,terrain: any) {
  if (!value.isEnd) return compileSet(value,terrain);
  const normal=value.discreteTest===undefined || value.isEnd===value.discreteTest;
  const customCoverage=Boolean(value.baseCoverage && value.coverage!==value.baseCoverage);
  const selection=value.selection??(customCoverage?'work_local':value.coverage?'max_coverage':'first');
  const lowerBound=normal?(value.lowerBound??(()=>0)):(()=>0);
  const id=value.target?key(value.target):value.targets?.length?key(value.targets[0]):'goal';
  const match=(p: any,t: any)=>{
    const count=value.coverage?value.coverage(p,t):Number(value.isEnd(p,t));
    const ids=count?(value.goalIds?.(p,t)??[id]):[];
    return {ids,count};
  };
  const directTargets=value.directTargets ?? (()=>{const p=value.directTarget?.();return p?[p]:[];});
  const anchors=value.anchors ?? (value.faceAnchors ? (view=terrain)=>value.faceAnchors(view??terrain)
    : value.point ? ()=>[{x:value.point.x,y:value.point.y,z:value.point.z,minY:value.point.y,maxY:value.point.y,radius:value.radius??0}]
    : ()=>directTargets().map((p: any)=>({x:p.x,y:p.y,z:p.z,minY:p.y,maxY:p.y,radius:value.radius??0})));
  const matches=value.matches ?? ((livePose: any,t=terrain)=>{
    const lp=normalizeLivePose(livePose);
    if (!lp) return false;
    return value.atPose ? value.atPose(lp.entity,cell(lp.pos),t) : value.isEnd(cell(lp.pos),t);
  });
  return {...value,selection,lowerBound,anchors,matches,editExcluded:value.editExcluded??neverExcluded,
    match,matchSteps:customCoverage?null:value.matchSteps,
    upperBound:customCoverage?()=>value.maxCoverage:value.upperBound??(()=>value.maxCoverage??1),
    liveIds:value.liveIds??((e: any,p: any,t: any)=>(value.atPose?value.atPose(e,p,t):value.isEnd(p,t))?[id]:[]),
    directTargets,
    snapshot:value.snapshot && (()=>navigationGoal(value.snapshot(),terrain)),
  };
}
