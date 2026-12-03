import { setImmediate as yieldTurn } from 'node:timers/promises';
import { AStar, searchPath } from './search.js';
import { breakable, EDIT_HORIZON } from './movements.js';
import { distance, offset } from './terrain.js';
import { routeDominates, stanceBucket, stanceCenter } from './stance-graph.js';
import { edit, eligibleContinuousDry } from './corridor.js';
import { computeAirMarginMs, estimateTimeToNearestAirMs, isPoseSubmerged } from '../world/work-quote.js';

const WORK_EXTRA_MS=2000/4.317;
const SLICE_MS=3;
const MAX_LABELS=24000;
const SEGMENT_EDGES=32;
const SEGMENT_CUTS=6;
const H_WEIGHT=1.35;
const STAGE='unified';
export const BARITONE_COEFFICIENTS=Object.freeze([1.5,2.0,2.5,3.0,4.0,5.0,10.0]);
const isPillar=(e: any)=>e?.primitive==='PillarUp' || e?.primitive==='DigAndPillar';

function withPlanMeta(plan: any,{witness,stats}: Record<string, any>={}) {
  const path=plan.path ?? [], tail=path.at(-1);
  const goalReached=plan.kind==='goal';
  const edits={broken:0,placed:0,opened:0};
  for (const edge of path) {
    edits.broken+=edge.toBreak?.length??0;
    edits.placed+=edge.toPlace?.length??0;
    edits.opened+=edge.toUse?.length??0;
  }
  const hasEdits=Boolean(edits.broken || edits.placed || edits.opened);
  return {...plan,stage:STAGE,edits,hasEdits,dry:path.length?!hasEdits:goalReached,goalReached,
    ...(tail && {prefixEnd:{x:tail.x,y:tail.y,z:tail.z},leg:{edges:path,endStance:tail,progressWitness:witness,edits}}),
    ...(witness && {progressWitness:witness}),...stats};
}
function estimateBuriedRockPace(moves: any,start: any,goal: any,gRef: any) {
  const t=moves?.terrain;
  if (!t || typeof t.at!=='function' || !gRef ||
      !Number.isFinite(gRef.x) || !Number.isFinite(gRef.y) || !Number.isFinite(gRef.z)) return 0;
  const isSolidRock=(b: any)=>Boolean(b && b.loaded && !b.fenced && !b.isAir && !b.isWaterVolume &&
    !b.isHazard && b.isFullBlock && breakable(b));
  const refCell={x:Math.floor(gRef.x),y:Math.floor(gRef.y),z:Math.floor(gRef.z)};
  const bRef=t.at(refCell);
  if (!isSolidRock(bRef)) return 0;
  let nearSolid=0;
  for (let dx=-1;dx<=1;dx++)
    for (let dy=-1;dy<=1;dy++)
      for (let dz=-1;dz<=1;dz++)
        if (isSolidRock(t.at({x:refCell.x+dx,y:refCell.y+dy,z:refCell.z+dz}))) nearSolid++;
  if (nearSolid<22) return 0;
  let interiorSolid=0, interiorTotal=0;
  if (distance(start,refCell)>3) {
    for (const frac of [.35,.5,.65,.8]) {
      interiorTotal++;
      const sample={
        x:Math.floor(start.x+(refCell.x-start.x)*frac),
        y:Math.floor(start.y+(refCell.y-start.y)*frac),
        z:Math.floor(start.z+(refCell.z-start.z)*frac),
      };
      if (isSolidRock(t.at(sample))) interiorSolid++;
    }
    if (interiorSolid<3) return 0;
  }
  const quote=typeof moves.digPrice==='function'
    ? moves.digPrice(t,start,refCell,bRef,start.remainingTools,start.hand)
    : {price:300};
  if (!quote || !Number.isFinite(quote.price) || quote.price<0) return 0;
  const tail=Number.isFinite(moves.digConfirmTailMs) && moves.digConfirmTailMs>=0 ? moves.digConfirmTailMs : 180;
  const solidRatio=(nearSolid/27)*(interiorTotal?interiorSolid/interiorTotal:1);
  return Math.min(350,Math.max(0,(quote.price+tail+180)*0.55*solidRatio));
}

function waterPrefixMargin(moves: any,path: any,node: any) {
  if (!path?.some((e: any)=>e.medium==='water')) return null;
  const t=moves?.terrain, airSupply=moves?.airSupply??null, oxygenLevel=moves?.oxygenLevel??null;
  let submergedMs=0;
  if (t && typeof t.at==='function' && typeof t.waterSurface==='function') {
    for (const e of path) {
      if (e.medium==='water' && isPoseSubmerged(t,{feet:stanceCenter(e),eyeHeight:1.62})) {
        submergedMs+=(e.cost??340);
      }
    }
    const tail=path.at(-1);
    const tailSubmerged=isPoseSubmerged(t,{feet:stanceCenter(tail),eyeHeight:1.62});
    if (!submergedMs && !tailSubmerged) return Infinity;
    const timeToNearestAirMs=tailSubmerged ? estimateTimeToNearestAirMs(t,stanceCenter(tail),{eyeHeight:1.62}) : 0;
    return computeAirMarginMs({airSupply,oxygenLevel,approachMs:submergedMs,expectedMs:0,receiptTailMs:0,timeToNearestAirMs});
  }
  return computeAirMarginMs({airSupply,oxygenLevel,approachMs:node?.g??0,expectedMs:0,receiptTailMs:0,timeToNearestAirMs:0});
}

export class TripPlanner {
  spec: any;
  timing: any;
  now: any;
  guard: any;
  onSearch: any;
  onSlice: any;
  deadlineMs: any;
  regions: any;
  clock: () => number;
  constructor({spec,timing,now,guard,onSearch,onSlice,deadlineMs=Infinity,regions}: Record<string, any>) {
    Object.assign(this,{spec,timing,now,guard,onSearch,onSlice,deadlineMs,regions});
    this.clock=()=>performance.now();
  }
  async plan(start: any,moves: any,goal: any,{prefix=false,invalid=()=>false,stopped=()=>false,triedExit=(_from?: any,_to?: any)=>false}: Record<string, any>={}) {
    const {timing,spec,clock,now}=this;
    const terrainEdit=spec.maxBreak>0 || spec.maxPlace>0;
    const editing=terrainEdit || spec.allowOpenDoors;
    const battle=goal.kind==='engage' && goal.combat!==false;
    const wallStart=now(), cpuStart=timing.cpuMs;
    const primaryTimeoutMs=battle?220:Math.min(500,spec.searchTimeoutMs);
    const wallEnd=Math.min(this.deadlineMs,wallStart+(battle?220:spec.searchTimeoutMs));
    const cpuEnd=cpuStart+(battle?190:spec.searchTimeoutMs);
    const anchored=moves.initial?.(start)??start;
    const upper=Math.max(1,goal.upperBound(moves.terrain),terrainEdit?goal.maxCoverage??1:0);
    const guideY=goal.guideY?.(anchored,moves.terrain);
    const gRef=goal.point ?? goal.targets?.[0] ?? (!battle && goal.kind!=='retreat' ? goal.directTargets?.()?.[0] : null) ??
      (Number.isFinite(guideY) ? {...anchored,y:guideY} : null);
    const guideTarget=gRef && moves.graph?.identify({x:Math.floor(gRef.x),y:gRef.y,z:Math.floor(gRef.z)});
    const portal=guideTarget && this.regions?.hint(anchored,guideTarget,clock,clock()+Math.max(0,Math.min(2,wallEnd-now())));
    const pace=moves.sprintAvailable?1000/5.612+10:1000/4.317+35;
    const rock=spec.mode==='wilderness' && (goal.selection==='first' || goal.selection==='work_local') ? estimateBuriedRockPace(moves,anchored,goal,gRef) : 0;
    const h=(p: any)=>{
      const dy=gRef ? gRef.y-p.y : 0;
      const lb=Math.max(goal.lowerBound(p),goal.kind==='surface'?dy:0);
      // A cut on a grade needs extra body clearance at the tread or
      // head, unlike a horizontal tunnel. Keep the nearby open-cave price.
      const grade=(dy>0?160:120)+rock;
      return (lb*(pace+rock)+Math.min(lb,Math.abs(dy))*grade)*H_WEIGHT;
    };
    const search=new AStar({start:anchored,neighbors:(p: any)=>moves.neighbors(p),heuristic:h,key:stanceBucket,
      dominates:editing?routeDominates:undefined,
      ...(portal && {tieBreak:(p: any)=>distance(p,portal.from)})});
    const notify=(status: any)=>this.onSearch?.({stage:STAGE,status,expanded:timing.expanded,searches:timing.searches});
    timing.searches++;notify('started');
    let best: any=null, first: any=null, checking: any=null, portalNode: any=null, outcome: any=null, witness: any=null;
    const work=goal.selection==='work_local', workExtraMs=goal.workExtraMs??WORK_EXTRA_MS;
    let seekContinuation=false;
    const view=(p: any)=>moves.terrainFor?.(p)??moves.terrain;
    const select=(exact: any)=>({kind:'goal',path:searchPath(best.node),cost:best.node.g,match:best.match,exact});
    const failure=(reason: any,subCause?: any)=>{
      const info=moves.failureInfo?.();
      return {kind:'failure',reason,...(subCause && {subCause}),...(info?.[0]===reason && {blocker:info[1].pos})};
    };
    const testStance=(node: any,match: any,cpu: any)=>{
      if (!match.count || best && (match.count<best.match.count || match.count===best.match.count && node.g>=best.node.g)) return;
      // One step onto a new block can be the destination; an isolated stack needs a way off.
      if (isPillar(node.data) && isPillar(node.parent?.data)) {
        const outlet=moves.pillarOutlet(node.data);
        if (!outlet) return;
        node.data.outlet=outlet;
      }
      first??={at:now(),cpu,g:node.g};
      if (work && node.g>first.g+workExtraMs) return;
      best={node,match};
      if (goal.selection==='first' || match.count>=upper) outcome=select(true);
    };

    const startH=h(anchored);
    const bestSoFar=new Array(BARITONE_COEFFICIENTS.length).fill(null);
    const bestSoFarScore=BARITONE_COEFFICIENTS.map(c=>c*startH);
    const recordBestSoFar=(node: any)=>{
      if (!node?.prefixable || !node.parent) return;
      if (startH>0.1 && !(node.h<startH-0.1)) return;
      for (let idx=0;idx<BARITONE_COEFFICIENTS.length;idx++) {
        const score=node.g+BARITONE_COEFFICIENTS[idx]*node.h;
        if (score<bestSoFarScore[idx]) {
          bestSoFarScore[idx]=score;
          bestSoFar[idx]=node;
        }
      }
    };
    const consider=(node: any)=>{
      const {data:p,parent}=node;
      if (!parent) return;
      const dy=p.y-(p.from?.y??p.y);
      const natural=p.medium==='water' ? /^(swim_|dive)/.test(p.motion) :
        p.medium==='climb' ? p.motion==='climb' : p.parkour || dy>=-spec.maxDropDown && dy<=1.25;
      const dry=!edit(p) && !p.bridge && !p.foothold && !p.occupied && !p.ice && natural;
      const safePlace=Boolean(
        (p.bridge || p.primitive==='PillarUp') &&
        !p.occupied && !p.ice &&
        (p.toPlace?.length??0)>0 &&
        (p.toBreak?.length??0)===0
      );
      node.unwritten=(parent.unwritten??!parent.parent) && dry;
      node.prefixable=(parent.prefixable??!parent.parent) && (dry || p.cutWitness && !p.occupied && !p.ice || safePlace);
      if (node.unwritten && portal && stanceBucket(p.from)===stanceBucket(portal.from) &&
          stanceBucket(p)===stanceBucket(portal.to)) portalNode=node;
      recordBestSoFar(node);
    };
    const segment=(node: any,witness: any,next: any=null,{allowSafePlace=false}: Record<string, any>={})=>{
      if (battle || !node?.prefixable) return null;
      const route=searchPath(node), path=[], visited=new Set([stanceBucket(anchored)]);
      let cuts=0;
      for (const e of route) {
        const n=e.toBreak?.length??0;
        if (path.length>=SEGMENT_EDGES || cuts+n>SEGMENT_CUTS) break;
        const id=stanceBucket(e);
        if (visited.has(id) || triedExit(e.from,e)) return null;
        visited.add(id);path.push(e);cuts+=n;
      }
      // Brake before any untested continuation, on support checked by the planner.
      while (path.length && eligibleContinuousDry(path.at(-1),spec.maxDropDown) &&
        moves.brakingSafe && !moves.brakingSafe(path.at(-1))) path.pop();
      const tail=path.at(-1);
      if (!tail) return null;
      const onward=route[path.length]??next;
      if (onward && (triedExit(onward.from,onward) || path.some(e=>stanceBucket(e)===stanceBucket(onward)) ||
          stanceBucket(onward)===stanceBucket(anchored))) return null;
      const to=onward && {x:onward.x,y:onward.y,z:onward.z,medium:onward.medium};
      const hasCuts=path.some(e=>e.cutWitness);
      const hasPlace=path.some(e=>(e.toPlace?.length??0)>0);
      let safePlacePrefix=false;
      if (hasCuts && hasPlace) return null;
      if (hasPlace) {
        if (!allowSafePlace) return null;
        if (startH>0.1 && !(h(tail)<startH-0.1)) return null;
        if (tail.medium!=='ground' || (moves.landingSafe && !moves.landingSafe(tail))) return null;
        safePlacePrefix=true;
        witness={kind:'witnessed_place',...(to && {to})};
      } else if (hasCuts) {
        // The frontier is real geometry in the overlay, not a blind probe.
        // Never buy a bridge/door/pillar on the strength of a provisional leg.
        if (!onward || onward.bridge || onward.foothold || edit(onward) && !onward.cutWitness || h(onward)>=startH) return null;
        if (tail.medium!=='ground' || !moves.landingSafe?.(tail)) return null;
        witness={kind:'witnessed_cut',to};
      } else if (to) witness={...witness,to};
      const air=waterPrefixMargin(moves,path,node);
      if (air!==null && air<=0) return null;
      return {path,safePrefix:!hasPlace && path.every(e=>eligibleContinuousDry(e,spec.maxDropDown)),
        ...(safePlacePrefix && {safePlacePrefix:true}),
        witness:air!==null ? {...witness,kind:'water_oxygen',airMarginMs:air} : witness};
    };
    const checked=(node: any)=>node?.prefixable && node.parent?.parent && !triedExit(node.data.from,node.data);
    const portalCut=()=>portalNode && search.best.get(portalNode.key)===portalNode &&
      segment(portalNode,{kind:'portal',portal:portal.kind});
    const bestSoFarCut=({allowSafePlace=true}: Record<string, any>={})=>{
      for (let idx=0;idx<BARITONE_COEFFICIENTS.length;idx++) {
        const cand=bestSoFar[idx];
        if (!cand || search.best.get(cand.key)!==cand) continue;
        const targetNode=search.closed.has(cand.key) ? cand : cand.parent;
        const nextEdge=search.closed.has(cand.key) ? null : cand.data;
        if (!targetNode?.parent) continue;
        const cut=segment(targetNode,{kind:'baritone_progress',coeff:BARITONE_COEFFICIENTS[idx]},nextEdge,{allowSafePlace});
        if (cut && cut.path.length && (startH<=0.1 || h(cut.path.at(-1))<startH-0.1)) return cut;
      }
      return null;
    };
    const entranceCut=(next: any,onBudget=false)=>{
      const cut=segment(next.parent,{kind:'loaded_entrance'},next.data,{allowSafePlace:onBudget});
      // A nearby excavation gets its full search before committing a dry
      // branch aimed away from the job. Budgeted dry detours can still roll.
      return cut && (!rock || h(next.data)<startH) &&
        (cut.witness.kind==='witnessed_cut' || cut.witness.kind==='witnessed_place' || onBudget || !terrainEdit || h(cut.path[0])<=startH) ? cut : null;
    };
    const liveEntrance=(onBudget=false)=>{
      const directed=portalCut();
      if (directed) return directed;
      if (onBudget) {
        const baritone=bestSoFarCut({allowSafePlace:true});
        if (baritone) return baritone;
      }
      // Only an open, already checked next edge witnesses an untried branch.
      // Retired / exhausted labels cannot become a prefix again.
      const options=search.open.items.filter(checked);
      if (checked(search.active)) options.push(search.active);
      options.sort((a,b)=>a.h-b.h || a.g-b.g || a.order-b.order);
      for (const next of options) {
        const cut=entranceCut(next,onBudget);
        if (cut) return cut;
      }
      return null;
    };

    while (!outcome) {
      if (stopped() || invalid()) { outcome={kind:stopped()?'discarded':'invalid'};break; }
      if (now()<wallEnd) this.guard();
      const at=clock();
      let elapsed=0, curNow;
      do {
        const cpu=timing.cpuMs+elapsed;
        curNow=now();
        if (curNow>=wallEnd || cpu>=cpuEnd || search.order>=MAX_LABELS) {
          outcome=best?select(false):failure('search_budget',curNow>=this.deadlineMs?'trip_deadline':
            curNow>=wallEnd?'plan_wall':cpu>=cpuEnd?'plan_work':'label_limit');
          break;
        }
        if (first && work && (cpu-first.cpu>=80 || curNow-first.at>=120)) { outcome=select(false);break; }
        if (checking) {
          const {node,iter,ids}=checking, {done,value}=iter.next();
          if (value) ids.push(value.id);
          if (done) { checking=null;testStance(node,{ids,count:ids.length},cpu); }
        } else {
          const next=search.next();
          if (next.status==='exhausted') { outcome=best?select(true):failure(moves.failure?.()??'no_stance');break; }
          if (next.status==='working') {
            const node=next.offered;
            if (node && search.best.get(node.key)===node) {
              consider(node);
              if (this.regions && !node.data.changes?.size && node.data.from && !node.data.occupied)
                this.regions.observe(node.data.from,node.data);
              if (seekContinuation && (portalNode===node && portalCut() ||
                  checked(node) && entranceCut(node))) break;
            }
          } else {
            const {node}=next;
            timing.expanded++;
            if (first && work && node.f>first.g+workExtraMs) { outcome=select(false);break; }
            const t=view(node.data);
            if (goal.matchSteps) checking={node,ids:[],iter:goal.matchSteps(node.data,t)};
            else testStance(node,goal.match(node.data,t),cpu);
          }
        }
        elapsed=clock()-at;
      } while (!outcome && elapsed<SLICE_MS);

      elapsed=Math.max(0,clock()-at);
      timing.cpuMs+=elapsed;timing.slices++;timing.maxSliceMs=Math.max(timing.maxSliceMs,elapsed);
      this.onSlice?.(elapsed);
      if (first && work) {
        timing.refinementCpuMs=Math.max(timing.refinementCpuMs??0,timing.cpuMs-first.cpu);
        timing.refinementWallMs=Math.max(timing.refinementWallMs??0,now()-first.at);
      }
      // A paused scheduler has not explored more terrain. Only work advances the prefix threshold.
      const ready=timing.cpuMs-cpuStart>=spec.firstSegmentMs;
      if (!outcome && !best && prefix && ready) {
        const primaryHit=(now()-wallStart)>=primaryTimeoutMs;
        const cut=liveEntrance() ?? (primaryHit ? bestSoFarCut() : null);
        if (cut) {
          const {witness:w,...leg}=cut;
          outcome={kind:'prefix',...leg};witness=w;
        } else {
          seekContinuation=true;
        }
      }
      if (!outcome) await yieldTurn();
    }
    if (outcome.kind==='goal') {
      const path=outcome.path;
      const firstEdit=path.findIndex(edit);
      // A completed long route may roll a natural lead-in. The local cursor
      // never starts an irreversible span cut off from its paid-for outlet.
      const end=prefix && firstEdit>=EDIT_HORIZON ? Math.min(firstEdit,EDIT_HORIZON)
        : prefix && firstEdit<0 ? Math.min(path.length,SEGMENT_EDGES) : path.length;
      if (end<path.length) {
        outcome={kind:'prefix',path:path.slice(0,end),cost:outcome.cost,localHorizon:true};
        witness={kind:'proven_route'};
      } else {
        witness={kind:'proven_route',complete:true};
      }
    } else if (outcome.kind==='failure' && prefix) {
      const unseen=outcome.reason==='unloaded' ? moves.failureInfo?.()?.[1].from : null;
      const cut=outcome.reason==='search_budget' && outcome.subCause!=='trip_deadline' ? liveEntrance(true) : unseen
        ? segment([...search.closed.values()].find(n=>n.data===unseen),{kind:'load_boundary'}) : null;
      if (cut) {
        const {witness:w,...leg}=cut;
        outcome={...outcome,...leg};witness=w;
      }
    }
    if (outcome.kind==='prefix') timing.prefixes++;
    notify(outcome.kind);
    const stats={offered:search.offered,admitted:search.admitted,evicted:search.evicted,expanded:search.expanded,passes:1};
    return withPlanMeta(outcome,{witness,stats});
  }
}

