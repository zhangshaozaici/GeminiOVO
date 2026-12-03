const eps=1e-7;
const axes=['x','y','z'];
const unit=[0,0,0,1,1,1];
const center=(p: any)=>({x:p.x+.5,y:p.y,z:p.z+.5});

export const edit=(edge: any)=>edge.toBreak?.length || edge.toPlace?.length || edge.toUse?.length;
export const groundMotion=(dy: any)=>dy>.6?'jump':dy<-.6?'drop':'walk';
export function eligibleContinuousDry(edge: any,maxDropDown: any) {
  if (!edge?.from || edge.bridge || edit(edge) || edge.occupied || edge.ice || edge.medium!=='ground' ||
      (edge.from.medium && edge.from.medium!=='ground')) return false;
  const dy=edge.y-edge.from.y;
  return dy>=-maxDropDown && dy<=1.25 &&
    (edge.motion===groundMotion(dy) || dy===0 && edge.motion==='diagonal');
}
export function eligibleContinuousWater(edge: any) {
  if (!edge?.from || edge.bridge || edit(edge) || edge.occupied || edge.ice || edge.waterLanding) return false;
  if (edge.medium!=='water' || (edge.from.medium && edge.from.medium!=='water')) return false;
  if (!['swim_horiz','swim_up','swim_down'].includes(edge.motion)) return false;
  const dx=Math.abs(edge.x-edge.from.x), dy=edge.y-edge.from.y, dz=Math.abs(edge.z-edge.from.z);
  return dx<=1 && dz<=1 && (dx+dz<=1) && dy>=-1.25 && dy<=1.25;
}

// Continuous segment vs. an open box, not a series of point samples.
export function crossesBox(a: any,b: any,box: any) {
  let enter=0, leave=1;
  for (let i=0;i<3;i++) {
    const k=axes[i], delta=b[k]-a[k], lo=box[i]+eps, hi=box[i+3]-eps;
    if (Math.abs(delta)<eps) {
      if (a[k]<=lo || a[k]>=hi) return false;
      continue;
    }
    const t1=(lo-a[k])/delta,t2=(hi-a[k])/delta;
    enter=Math.max(enter,Math.min(t1,t2)); leave=Math.min(leave,Math.max(t1,t2));
    if (enter>=leave) return false;
  }
  return true;
}

export function sweptBodyClear(t: any,a: any,b: any,{width=.6,height=1.8,pad=.015,dry=false}: Record<string, any>={}) {
  const half=width/2+pad;
  for (let x=Math.floor(Math.min(a.x,b.x)-half);x<=Math.floor(Math.max(a.x,b.x)+half);x++)
    for (let z=Math.floor(Math.min(a.z,b.z)-half);z<=Math.floor(Math.max(a.z,b.z)+half);z++)
      for (let y=Math.floor(Math.min(a.y,b.y))-1;y<=Math.floor(Math.max(a.y,b.y)+height);y++) {
        const pos={x,y,z}, s=t.at(pos);
        let shapes;
        if (!s.loaded || s.fenced || s.isHazard || (dry && (s.isPointedDripstone ||
            (s.isWoodenDoorLike && !s.properties.open)))) {
          shapes=[unit];
        } else if (dry && (s.isWaterVolume || s.isWaterlogged)) {
          const ws=typeof t.waterSurface==='function'?t.waterSurface(pos):null;
          const fluidTop=ws!==null?Math.max(0,Math.min(1,ws-y)):1;
          shapes=s.shapes;
          if (fluidTop>eps && crossesBox(a,b,[x-half,y-height,z-half,x+1+half,y+fluidTop,z+1+half])) return false;
        } else {
          shapes=s.shapes;
        }
        for (const [x0,y0,z0,x1,y1,z1] of shapes)
          if (crossesBox(a,b,[x+x0-half,y+y0-height,z+z0-half,x+x1+half,y+y1,z+z1+half])) return false;
      }
  return true;
}

// Contact is the intersection of the actual foot rectangle and a collision
// shape's horizontal top. Touching only along an edge carries no weight.
function* supportTops(t: any,a: any,b: any,width: any,tolerance: any) {
  const half=width/2, low=Math.floor(a.y-tolerance)-1, high=Math.floor(a.y+tolerance);
  for (let x=Math.floor(Math.min(a.x,b.x)-half);x<Math.max(a.x,b.x)+half;x++)
    for (let z=Math.floor(Math.min(a.z,b.z)-half);z<Math.max(a.z,b.z)+half;z++)
      for (let y=low;y<=high;y++) {
        const block=t.at({x,y,z});
        if (!block.isSolidFloor) continue;
        for (const [x0,,z0,x1,y1,z1] of block.shapes) {
          const top=y+y1;
          if (Math.abs(top-a.y)>=tolerance || x1-x0<=eps || z1-z0<=eps) continue;
          yield {stand:{x,y:top,z},ice:block.isIce,loX:x+x0-half,hiX:x+x1+half,loZ:z+z0-half,hiZ:z+z1+half};
        }
      }
}

const insideTop=(p: any,s: any)=>p.x>s.loX+eps && p.x<s.hiX-eps && p.z>s.loZ+eps && p.z<s.hiZ-eps;
export function footprintSupports(t: any,feet: any,{width=.6,height=1.8,tolerance=.16}: Record<string, any>={}) {
  const tops=[...supportTops(t,feet,feet,width,tolerance)].filter(s=>insideTop(feet,s));
  if (!tops.length) return [];
  if (!t.obstacles(t.bodyBoxAt(feet,width,height)).length) return tops;
  return tops.filter(s=>feet.y<s.stand.y && s.stand.y-feet.y<=.002 &&
    !t.obstacles(t.bodyBoxAt({x:feet.x,y:s.stand.y,z:feet.z},width,height)).length);
}

function pushSupportInterval(intervals: any,a: any,b: any,loX: any,hiX: any,loZ: any,hiZ: any) {
  let start=-Infinity, end=Infinity;
  for (const [k,lo,hi] of [['x',loX+eps,hiX-eps],['z',loZ+eps,hiZ-eps]]) {
    const d=b[k]-a[k];
    if (!d) {
      if (a[k]<=lo || a[k]>=hi) return;
    } else {
      const u=(lo-a[k])/d, v=(hi-a[k])/d;
      start=Math.max(start,Math.min(u,v)); end=Math.min(end,Math.max(u,v));
    }
  }
  if (start<end && start<1 && end>0) intervals.push([start,end]);
}

function intervalsCover(intervals: any) {
  let covered=0;
  for (const [lo,hi] of intervals.sort((u: any,v: any)=>u[0]-v[0])) {
    if (lo>=covered) return false;
    covered=Math.max(covered,hi);
    if (covered>1) return true;
  }
  return false;
}

// Unlike the sprint envelope, this only requires positive support along a
// slow take-up/brake. Merge time intervals; no gaps or point contacts count.
export function footprintCorridor(t: any,a: any,b: any,{width=.6,height=1.8}: Record<string, any>={}) {
  if (Math.abs(a.y-b.y)>eps || !sweptBodyClear(t,a,b,{width,height,pad:0,dry:true})) return false;
  const intervals: any[]=[];
  for (const s of supportTops(t,a,b,width,1e-5)) pushSupportInterval(intervals,a,b,s.loX,s.hiX,s.loZ,s.hiZ);
  return intervalsCover(intervals);
}

// Continuous support across flat and step-height (<= 0.6) ground surfaces,
// supporting dirt_path, farmland, slabs, stairs, carpets, and snow while
// preserving swept body clearance and hazard/ice avoidance.
export function groundCorridor(t: any,a: any,b: any,{width=.6,height=1.8,pad=.015,allowIce=false}: Record<string, any>={}) {
  const dy=b.y-a.y;
  if (Math.abs(dy)>.6+eps) return false;
  const pose={width,height,pad,dry:true};
  if (Math.abs(dy)<=eps) {
    if (!sweptBodyClear(t,a,b,pose)) return false;
  } else {
    const crest=Math.max(a.y,b.y), aboveA={...a,y:crest}, aboveB={...b,y:crest};
    if (!sweptBodyClear(t,a,aboveA,pose) || !sweptBodyClear(t,aboveA,aboveB,pose) ||
        !sweptBodyClear(t,aboveB,b,pose)) return false;
  }
  const minY=Math.min(a.y,b.y), maxY=Math.max(a.y,b.y), half=width/2+pad;
  const dx=b.x-a.x, dz=b.z-a.z, isPoint=Math.abs(dx)<=eps && Math.abs(dz)<=eps;
  const intervals: any[]=[];
  let startCovered=false, endCovered=false;
  for (let x=Math.floor(Math.min(a.x,b.x)-half);x<Math.max(a.x,b.x)+half;x++)
    for (let z=Math.floor(Math.min(a.z,b.z)-half);z<Math.max(a.z,b.z)+half;z++)
      for (let y=Math.floor(minY-.6)-1;y<=Math.floor(maxY+.6);y++) {
        const block=t.at({x,y,z});
        if (!block.loaded || block.fenced || !block.isSolidFloor || block.isWater || (!allowIce && block.isIce)) continue;
        for (const [x0,,z0,x1,y1,z1] of block.shapes) {
          const top=y+y1;
          if (x1-x0<=eps || z1-z0<=eps || top<maxY-.6-eps || top>minY+.6+eps) continue;
          const loX=x+x0-width/2, hiX=x+x1+width/2, loZ=z+z0-width/2, hiZ=z+z1+width/2;
          const hitsA=Math.abs(top-a.y)<1e-5 && a.x>loX+eps && a.x<hiX-eps && a.z>loZ+eps && a.z<hiZ-eps;
          const hitsB=Math.abs(top-b.y)<1e-5 && b.x>loX+eps && b.x<hiX-eps && b.z>loZ+eps && b.z<hiZ-eps;
          if (hitsA) startCovered=true;
          if (hitsB) endCovered=true;
          if (isPoint) {
            if (hitsA && hitsB) return true;
            continue;
          }
          pushSupportInterval(intervals,a,b,loX,hiX,loZ,hiZ);
        }
      }
  if (isPoint || !startCovered || !endCovered) return false;
  return intervalsCover(intervals);
}

// O(1) voxel clearance + headroom + non-hazard support check for step-up jumps (0.6 < dy <= 1.25).
export function jumpCorridor(t: any,from: any,to: any,{width=.6,height=1.8,pad=0,blocked}: Record<string, any>={}) {
  const dx=to.x-from.x, dz=to.z-from.z, dy=to.y-from.y;
  if (dy<=.6 || dy>1.25+eps || Math.max(Math.abs(dx),Math.abs(dz))!==1 ||
      t.surfaceAt(from)!==from.y || t.surfaceAt(to)!==to.y ||
      t.at(from).isWater || t.at(to).isWater) return null;
  const crest=to.y+.02, a=center(from), b=center(to);
  const aboveA={...a,y:crest}, aboveB={...b,y:crest};
  const dry={width,height,pad,dry:true};
  if (!sweptBodyClear(t,a,aboveA,dry) || !sweptBodyClear(t,aboveA,aboveB,dry) ||
      !sweptBodyClear(t,aboveB,b,dry)) return null;
  if (blocked && (blocked(a,aboveA) || blocked(aboveA,aboveB) || blocked(aboveB,b))) return null;
  const ms=Math.max(450,Math.hypot(dx,dz)*1000/4.317+150);
  return {ms,crest,clipped:false};
}

// Certify both stances and the volume above the lip, not a diagonal ray
// through the higher support. These are adjacent steps, never gap jumps.
export function elevationCorridor(t: any,from: any,to: any,pose?: any,maxDropDown?: any) {
  const dy=to.y-from.y;
  if (!dy || dy>1.25 || dy < -maxDropDown) return false;
  if (dy>.6) return !!jumpCorridor(t,from,to,pose);
  if (Math.abs(from.x-to.x)+Math.abs(from.z-to.z)!==1) return false;
  const a=center(from), b=center(to);
  if (![from,to].every(p=>t.surfaceAt(p)===p.y && groundCorridor(t,center(p),center(p),pose))) return false;
  if (t.transitionBoxes(from,to).some((box: any)=>t.obstacles(box).length)) return false;
  const crest=Math.max(from.y,to.y);
  const above=(p: any)=>({...p,y:crest}), dry={...pose,dry:true};
  return sweptBodyClear(t,a,above(a),dry) && sweptBodyClear(t,above(a),above(b),dry) &&
    sweptBodyClear(t,above(b),b,dry);
}

// Verify exact combat foot positions, including the run-out past a requested step.
export function verifyNavigationStep({from,to,terrain:t,inside=(_p?: any)=>true,velocity,kind,maxDropDown=1}: Record<string, any>) {
  if (!t || !inside(from)) return null;
  const dry={pad:0,dry:true};
  const ground=(a: any,b: any)=>groundCorridor(t,a,b,dry);
  const tops=(a: any,b: any,min: any,max: any)=>supportTops(t,{...a,y:(min+max)/2},b,.6,(max-min)/2+eps);
  const landings=(p: any,min: any,max: any)=>[...new Set([...tops(p,p,min,max)]
    .filter(s=>!s.ice && insideTop(p,s)).map(s=>s.stand.y))]
    .sort((a,b)=>Math.abs(a-p.y)-Math.abs(b-p.y)).map(y=>({...p,y}));
  const start=ground(from,from)?from:landings(from,from.y-.16,from.y+.002)
    .find(p=>inside(p) && ground(p,p));
  if (!start) return null;

  const dx=to.x-start.x, dz=to.z-start.z, length=Math.hypot(dx,dz);
  const maxJump=1.25;
  if (!length) {
    const pos={...to,y:start.y}, crest={...pos,y:pos.y+maxJump};
    return {pos,jump:false,jumpClear:kind==='hold' && inside(crest) && sweptBodyClear(t,pos,crest,dry)};
  }
  const speed=Math.hypot(velocity?.x??0,velocity?.z??0);
  const slow=kind!=='knockback' && kind!=='sprint' && speed<.045;
  const brake=Math.min(.35,2*speed+.12)/length;
  const runout=(pos: any)=>({...pos,x:pos.x+dx*brake,z:pos.z+dz*brake});
  const supported=(p: any)=>{
    const x=Math.floor(p.x), y=Math.ceil(p.y-eps)-1, z=Math.floor(p.z);
    const floor=t.at({x,y,z});
    return floor.isSolidFloor && !floor.isIce && !floor.isWater && floor.shapes.some(([x0,,z0,x1,y1,z1]: any)=>
      Math.abs(y+y1-p.y)<=eps && p.x>=x+x0 && p.x<=x+x1 && p.z>=z+z0 && p.z<=z+z1);
  };
  const lands=(pos: any,footprint=false)=>{
    const stop=runout(pos);
    return inside(pos) && inside(stop) && (footprint || supported(pos) && supported(stop)) && ground(pos,stop);
  };
  const flat={...to,y:start.y};
  if (ground(start,flat) && lands(flat,slow)) return {pos:flat,jump:false};

  for (const pos of landings(flat,start.y-maxDropDown,start.y+maxJump)) {
    const dy=pos.y-start.y, jump=dy>.6;
    if (Math.abs(dy)<=eps || (jump && kind==='knockback') || !lands(pos)) continue;
    if (Math.abs(dy)<=.6) {
      if (ground(start,pos)) return {pos,jump:false};
      continue;
    }
    const intervals: any[]=[];
    for (const s of tops(start,pos,Math.min(start.y,pos.y),Math.max(start.y,pos.y))) {
      if (s.ice || Math.min(Math.abs(s.stand.y-start.y),Math.abs(s.stand.y-pos.y))>eps) continue;
      pushSupportInterval(intervals,start,pos,s.loX,s.hiX,s.loZ,s.hiZ);
    }
    if (!intervalsCover(intervals)) continue; // A step up/down, not a gap jump.
    const y=jump?start.y+maxJump:start.y, a={...start,y}, b={...pos,y};
    if (inside(a) && inside(b) && sweptBodyClear(t,start,a,dry) &&
        sweptBodyClear(t,a,b,dry) && sweptBodyClear(t,b,pos,dry)) return {pos,jump};
  }
  return null;
}

export function waterCorridor(t: any,a: any,b: any,{width=.6,height=1.8,pad=.015}: Record<string, any>={}) {
  if (!a || !b || Math.abs(b.y-a.y)>1.35+eps) return false;
  if (!sweptBodyClear(t,a,b,{width,height,pad,dry:false})) return false;
  const dest={x:Math.floor(b.x),y:Math.floor(b.y),z:Math.floor(b.z)};
  const bd=t.at(dest);
  if (!bd.loaded || bd.fenced || bd.isHazard || !bd.isWaterVolume) return false;
  return t.hasBodyClearance(dest,b.y);
}

export function corridorBounds(a: any,b: any,brake: any,height: any,width: any,crest: any) {
  const half=width/2+.015;
  return [Math.floor(Math.min(a.x,b.x,brake.x)-half),Math.floor(Math.min(a.y,b.y))-1,
    Math.floor(Math.min(a.z,b.z,brake.z)-half),Math.floor(Math.max(a.x,b.x,brake.x)+half),
    Math.max(Math.ceil(Math.max(a.y,b.y)+height),Math.floor(Math.max(crest,brake.y)+height)),
    Math.floor(Math.max(a.z,b.z,brake.z)+half)];
}
