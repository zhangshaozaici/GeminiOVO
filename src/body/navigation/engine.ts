import { ContractError } from '../../contracts/index.js';
import { EntityIndex, NavigationMovements, naturalScaffolds, navigationMiningTools, routeSpec, startMove, toolAdmits } from './movements.js';
import { JourneyExits, TripMemory, GlobalOscillationWatchdog } from './stuck-watchdog.js';
import { Executor, NavigationStop } from './executor.js';
import { GoalSet, Goals, navigationGoal } from './goals.js';
import { cell, key, offset, distance, pickupOffset, withinPickupBox } from './terrain.js';
import { stanceBucket, stanceCenter } from './stance-graph.js';
import { edit, eligibleContinuousDry, eligibleContinuousWater, elevationCorridor, footprintCorridor, groundCorridor, jumpCorridor, sweptBodyClear, waterCorridor } from './corridor.js';
import { STOP_XZ } from './work-geometry.js';
import { TripPlanner } from './planner.js';
import { scaffoldSupply } from './bridging.js';
import { isStableWaterExit } from './locomotion.js';
import { MOVE_TIMEOUT_CONFIRM_GRACE_MS, resolvePendingWriteGraceMs } from './step-actions.js';
import { canAdvancePrefix, isAllowedPrefixEditWitness } from './prefix-policy.js';

const edgeHasEdit=(e: any)=>Boolean(edit(e) || e?.bridge || e?.foothold);
const isPrefix=(plan: any)=>plan?.kind==='prefix' && plan.path?.length && !plan.path.some(edgeHasEdit);
const safeSubCause=(s: any)=>(s && s!=='changed')?s:null;
function edgeCorridorBounds(from: any,to: any) {
  if (to.parkour?.bounds) return to.parkour.bounds;
  return [
    Math.min(from.x,to.x)-1, Math.floor(Math.min(from.y,to.y))-1, Math.min(from.z,to.z)-1,
    Math.max(from.x,to.x)+1, Math.floor(Math.max(from.y,to.y))+3, Math.max(from.z,to.z)+1,
  ];
}
const transient=new Set(['stuck','changed','blocked_entity','no_pose','correction','hazard_transition','recenter_failed']);
const retryByReason: Record<string, string>={needs_tool:'inventory_change',missing_scaffold:'inventory_change',unloaded:'chunk_load',
  changed:'world_change',unsafe_edit:'world_change',zone_denied:'authorization_change',no_stance:'world_change',
  no_path:'world_change',no_pose:'pose_change',correction:'pose_change',blocked_entity:'entity_move',
  target_gone:'target_change',search_budget:'new_budget',edit_budget:'new_budget',
  move_timeout:'new_budget',
  unconfirmed_edit:'authoritative_receipt',write_fence:'authoritative_receipt'};

function directAim(ex: any,goal: any,stance: any,{fine=false,avoidDrops=[]}: Record<string, any>={}) {
  if (ex.host.advanceVoxel || goal.allowsEdge) return null;
  const p=ex.pose(), feet={...p,y:stance.y}, t=ex.t.cached();
  if (Math.abs(p.y-stance.y)>.08 || ex.bot.entity.onGround===false) return null;
  const entity=ex.bot.entity, pose={width:entity.width??.6,height:entity.height??1.8};
  const goals=(goal.directTargets?.()??[]).sort((a: any,b: any)=>distance(p,a)-distance(p,b)).slice(0,4);
  const samples=[];
  if (fine) {
    const target=goal.finishPoint?.(stance)??goal.point;
    if (target) {
      const targetPt={...target,y:stance.y};
      samples.push(targetPt,{x:(feet.x+targetPt.x)/2,y:stance.y,z:(feet.z+targetPt.z)/2});
      if (goal.radius>0) {
        const bounded=(n: any,k: any)=>Math.max(stance[k]+.32,Math.min(stance[k]+.68,n));
        samples.push({x:bounded(target.x,'x'),y:stance.y,z:bounded(target.z,'z')});
      }
    }
    if (goal.kind==='pickup') {
      for (const q of goals) {
        samples.push({
          x:Math.max(stance.x+.3,Math.min(stance.x+.7,q.x)),
          y:stance.y,
          z:Math.max(stance.z+.3,Math.min(stance.z+.7,q.z)),
        });
      }
    }
    samples.push(stanceCenter(stance));
  } else {
    for (const q of goals) {
      const dx=q.x-p.x, dz=q.z-p.z;
      if (goal.kind==='pickup') {
        // Aim just inside the nearest side/corner of the pickup envelope.
        const [x,y,z]=pickupOffset(p,q,pose.width,pose.height);
        if (!y && Math.hypot(x,z)<=3) {
          const aim=offset(feet,x+.09*Math.sign(x),0,z+.09*Math.sign(z));
          if (withinPickupBox(aim,q,pose.width,pose.height)) samples.push(aim);
        }
        const clamped={
          x:Math.max(stance.x+.3,Math.min(stance.x+.7,q.x)),
          y:stance.y,
          z:Math.max(stance.z+.3,Math.min(stance.z+.7,q.z)),
        };
        if (withinPickupBox(clamped,q,pose.width,pose.height)) samples.push(clamped);
        if (y || Math.hypot(x,z)>3) continue;
      }
      if (goal.kind==='engage' && distance(p,q)>6) continue;
      const heading=Math.atan2(dz,dx)+(goal.kind==='retreat'?Math.PI:0);
      for (const turn of goal.kind==='pickup'?[0]:[0,.65,-.65,1.25,-1.25,Math.PI])
        for (const length of [.45,.9,1.45,2,2.45,2.95])
          samples.push(offset(feet,Math.cos(heading+turn)*length,0,Math.sin(heading+turn)*length));
    }
  }
  const entersAvoidDrop=(aim: any)=>{
    if (!avoidDrops?.length) return false;
    const mid={x:(feet.x+aim.x)/2,y:(feet.y+aim.y)/2,z:(feet.z+aim.z)/2};
    for (const drop of avoidDrops) {
      const dp=drop?.pos??drop?.position??drop;
      if (!dp || !Number.isFinite(dp.x) || !Number.isFinite(dp.y) || !Number.isFinite(dp.z)) continue;
      if (goal.kind==='pickup' && goals.some((g: any)=>distance(dp,g)<=.25)) continue;
      const fromIn=withinPickupBox(feet,dp), toIn=withinPickupBox(aim,dp), midIn=withinPickupBox(mid,dp);
      if ((!fromIn && (toIn || midIn)) || (fromIn && (toIn || midIn) && distance(aim,dp)<distance(feet,dp)-1e-6))
        return true;
    }
    return false;
  };
  const index=ex.entities();
  const useFootprint=fine || goal.kind==='point';
  const needCover=goal.kind==='retreat' && goal.prefersCover?.();
  for (const aim of samples.sort((a,b)=>distance(feet,a)-distance(feet,b))) {
    const at={...cell(aim),y:stance.y}, surface=t.surfaceAt(at);
    if (distance(feet,aim)<.025 || distance(feet,aim)>3.001 ||
        surface===null || Math.abs(surface-stance.y)>1e-4 ||
        (goal.constraints?.flatArea && !goal.constraints.flatArea(aim)) ||
        entersAvoidDrop(aim) ||
        (needCover && !goal.isOccluded?.(aim,t)) ||
        !goal.liveIds({...entity,position:aim},at,t).length ||
        !(useFootprint?footprintCorridor(t,feet,aim,pose):groundCorridor(t,feet,aim,pose)) ||
        index.blocksSweep(feet,aim,pose.width,pose.height)) continue;
    const minStop=goal.finishPoint && goal.range>0 ? Math.min(STOP_XZ,Math.max(.025,goal.range*.45))
      : goal.radius>0?Math.min(STOP_XZ,Math.max(.08,goal.radius*.45)):.08;
    return {...at,y:stance.y,aim,stopXz:minStop,motion:'walk',medium:'ground'};
  }
  return null;
}

function tripTiming(): Record<string, any> {
  return {cpuMs:0,maxSliceMs:0,slices:0,searches:0,expanded:0,prefixes:0,
    refinementCpuMs:0,refinementWallMs:0,directAttempts:0,pathCostMs:null,elapsedMs:0,
    searchMs:0,execMs:0,totalMs:0,firstInputMs:null};
}

export class NavigationEngine {
  host: any;
  memory: any;
  constructor(host: any) { this.host=host; this.memory=host.memory ?? new TripMemory(); }
  run(goal: any,input: any={},ctx: Record<string, any>={}) { return this.navigate(goal,input,ctx,false); }
  // Probe is advisory: it never acquires controls or advances pos/frontier.
  probe(goalSet: any,input: any={},ctx: Record<string, any>={}) { return this.navigate(goalSet,input,ctx,true); }
  // Combat and construction can ask for one local move without another
  // controller or lease. A foothold is still quoted and confirmed by Executor.
  shortStep(goal: any,input: Record<string, any>={},ctx: Record<string, any>={}) {
    const pos=this.host.bot.entity.position;
    return this.run(Goals.withLeash(goal,{pos,radius:3}),{...input,mode:'safe',maxBreak:0,
      maxPlace:input.maxPlace??0,allowOpenDoors:false,allowLongParkour:false},{...ctx,shortStep:true});
  }

  async navigate(value: any,input: any,ctx: any,probe: any) {
    const {bot,body,blockPolicy,worldProfile,verifier}=this.host, memory=this.memory;
    const epoch=ctx.epoch??body.epoch, dimension=this.host.dimension();
    if (!probe) memory.scope(epoch,dimension);
    const base=this.host.terrain;
    const isNavBlockedKey=(k: any,c: any)=>{
      if (memory.epoch===epoch && memory.dimension===dimension && memory.pendingDoors.has(k)) return true;
      if (typeof base.isNavBlockedFn==='function') return Boolean(base.isNavBlockedFn(k,c));
      if (typeof verifier?.isGeometryUncertain==='function') {
        if (verifier.isGeometryUncertain(k) || verifier.uncertainCells?.has(k)) return true;
        return Boolean(!verifier.isWriteLocked?.(k) && base.isCellUncertain?.(k,c));
      }
      if (verifier?.uncertainCells?.has(k)) return true;
      return Boolean(base.isCellUncertain?.(k,c));
    };
    const isWriteFencedKey=(k: any,c: any)=>{
      if (memory.epoch===epoch && memory.dimension===dimension && memory.pendingDoors.has(k)) return true;
      if (typeof base.isWriteFencedFn==='function' && base.isWriteFencedFn(k,c)) return true;
      if (typeof verifier?.isWriteLocked==='function' && verifier.isWriteLocked(k)) return true;
      if (verifier?.uncertainCells?.has(k)) return true;
      return Boolean(typeof base.isWriteFencedFn!=='function' && base.isCellUncertain?.(k,c));
    };
    const hasActiveNavFences=()=>{
      if (memory.epoch===epoch && memory.dimension===dimension && memory.pendingDoors.size>0) return true;
      if (typeof base.hasActiveNavFencesFn==='function') {
        if (base.hasActiveNavFencesFn()) return true;
        if (typeof base.isNavBlockedFn==='function') return false;
      } else if (typeof base.isNavBlockedFn==='function' || typeof base.isCellUncertain==='function') {
        return true;
      }
      if (typeof verifier?.hasActiveNavFences==='function') {
        if (verifier.hasActiveNavFences()) return true;
      } else if (typeof verifier?.isGeometryUncertain==='function' || (verifier?.uncertainCells?.size ?? 0)>0) {
        return true;
      }
      return false;
    };
    const terrain=base.withFenceOverrides({ isNavBlockedKey, isWriteFencedKey, hasActiveNavFences });
    const opts=typeof input==='string'?{mode:input}:input;
    const route=typeof value.route==='string'?{mode:value.route}:value.route;
    const goal=navigationGoal(value,terrain), edits={broken:0,placed:0,opened:0}, timing=tripTiming();
    const flatArea=goal.constraints?.flatArea;
    const mergedRoute={...route,...opts};
    const pickupSafe=goal.kind==='pickup' && mergedRoute.mode!=='wilderness';
    const spec=routeSpec({...mergedRoute,
      ...(pickupSafe && {mode:'safe',maxBreak:0,maxPlace:0,allowOpenDoors:false}),
      ...(flatArea && {allowWater:false,maxDropDown:0,allowSprintJump:false}),
      ...((flatArea || this.host.advanceVoxel || !bot.physics?.simulatePlayer) &&
        {allowParkour:false,allowLongParkour:false})});
    const eligible=(edge: any)=>!edgeHasEdit(edge) && eligibleContinuousDry(edge,spec.maxDropDown);
    const eligibleWater=(edge: any)=>!edgeHasEdit(edge) && eligibleContinuousWater(edge) && edge.y===edge.from.y && edge.motion==='swim_horiz';
    const flatEdge=(edge: any,t: any)=>eligible(edge) && edge.y===edge.from.y && flatArea(stanceCenter(edge)) &&
      groundCorridor(t,stanceCenter(edge.from),stanceCenter(edge));
    const permittedEdge=(edge: any,t: any)=>(!flatArea || flatEdge(edge,t)) && (!goal.allowsEdge || goal.allowsEdge(edge));
    const host={...this.host,terrain,memory};
    const now=host.now??(()=>performance.now()), started=now(), planningStarted=performance.now();
    const end=Math.min(started+(ctx.timeoutMs??30000),ctx.deadlineMs??Infinity);
    const deadline=new AbortController();
    const signal=ctx.signal?AbortSignal.any([ctx.signal,deadline.signal]):deadline.signal;
    let ex: any=null;
    const expired=()=>deadline.signal.aborted || (ex?.pendingWrite
      ? resolvePendingWriteGraceMs(ex,now(),MOVE_TIMEOUT_CONFIRM_GRACE_MS)<=0
      : now()>=end);
    const guard=(deadlineReason='move_timeout')=>{
      if (ctx.signal?.aborted || (ctx.softYieldSignal?.aborted && !ex?.pendingWrite) ||
          epoch!==body.epoch || host.dimension()!==dimension ||
          ctx.stopGeneration!==undefined && body.stopGeneration!==undefined && ctx.stopGeneration!==body.stopGeneration)
        throw new NavigationStop('interrupted');
      if (expired()) throw new NavigationStop(deadlineReason);
      ctx.guard?.();
      if (goal.valid && !goal.valid()) throw new NavigationStop('target_gone');
    };
    ex=new Executor(host,spec,{...ctx,epoch,dimension,guard,goal,deadlineMs:end,signal,
      markFirstInput:()=>{
        timing.firstInputMs??=Math.max(0,now()-started);
        ctx.markFirstInput?.();
      },
      onPlaceConfirm:(ms: any)=>{memory.recordPlaceConfirm(ms);ctx.recordPhase?.('place_confirm_ms',ms);}},edits);
    const scopedMemory=memory.epoch===epoch && memory.dimension===dimension ? memory : null;
    const regions=scopedMemory?.regions;
    const planner=new TripPlanner({spec,timing,now,guard:()=>guard('search_budget'),deadlineMs:end,onSearch:ctx.onSearch,onSlice:ctx.onPlanningSlice,
      regions:probe?null:regions});
    // Background planning can overlap movement. Count its wall time only
    // when the foreground actually waits for that plan.
    const awaitPlan=async (plan: any)=>{
      const at=now();
      try { return await plan(); }
      finally { timing.searchMs+=Math.max(0,now()-at); }
    };
    const position=(p: any)=>({x:p.x,y:p.y,z:p.z});
    let stage='P0', frontier: any=null, selected: any=null, coveredIds: any[]=[], blocker: any, background: any;
    let lastBudgetInfo: any=null,lastPlanStats: any=null,coverTried=false;
    const startPos=bot.entity?.position?ex.pose():null;
    let observed=startPos?{...startPos}:null;
    let lastReason: any=null,exact=false,recovered=false;
    const triedExits=new JourneyExits((seq: any,bounds: any)=>ex.corridorChanged(seq,bounds));
    const correctedExits=new Map();
    let rejectedOrigin: any=null;
    const live=(p: any)=>goal.liveIds(bot.entity,p,terrain);
    const verifiedSegment=()=>{
      if (timing.firstSegmentMs===undefined) timing.firstSegmentMs=performance.now()-planningStarted;
    };
    const result=(reached: any,reason: any=null,code: any=reason,extraDiag: any=null)=>{
      const pos=bot.entity?.position?ex.pose():observed, pendingWrite=ex.pendingWrite;
      const pending=Boolean(pendingWrite);
      if (pending) { reached=false;if (reason!=='move_timeout') reason=code='unconfirmed_edit'; }
      timing.elapsedMs=Math.max(0,now()-started);
      timing.totalMs=timing.elapsedMs;
      timing.execMs=Math.max(0,timing.totalMs-timing.searchMs);
      if (!probe && pos) {
        ctx.mutationRecord?.recordObservedPose?.(pos);
        ctx.mutationRecord?.recordEdits?.(edits);
      }
      const movedDist=(pos && startPos)?distance(pos,startPos):0;
      const zeroEdits=edits.broken===0 && edits.placed===0 && edits.opened===0;
      const untouched=!pending && reason!=='unconfirmed_edit' && zeroEdits && movedDist<.15;
      const dryInterrupted=!pending && reason==='interrupted' && zeroEdits;
      const effects=pending || reason==='unconfirmed_edit' ? 'unknown'
        : (reached || untouched || dryInterrupted) ? 'confirmed' : 'partial';
      const diagStats=reason==='search_budget' ? (extraDiag ?? lastBudgetInfo ?? lastPlanStats) : null;
      const offered=diagStats?.offered, admitted=diagStats?.admitted, evicted=diagStats?.evicted, expanded=diagStats?.expanded;
      return {reached,partial:!reached,effects,dispatched:ex.inputsSent>0,
        basis:'observed_pose', pos,frontier:frontier??pos,
        distance:pos?(goal.distanceTo?.(pos)??(goal.point?distance(pos,goal.point):goal.heuristic(pos))):null,
        edits,...(ex.confirmedBridgeCells && {confirmedBridgeCells:ex.confirmedBridgeCells}),reason,stage,
        diagnosis:{code:code??'arrived',...(blocker && {blocker}),
          ...(!reached && lastReason && lastReason!==reason && {transientReason:lastReason}),
          ...(reason==='search_budget' && {
            subCause:safeSubCause(extraDiag?.subCause ?? lastBudgetInfo?.subCause) ?? 'round_limit',
            ...(Number.isFinite(offered) && {offered}),
            ...(Number.isFinite(admitted) && {admitted}),
            ...(Number.isFinite(evicted) && {evicted}),
            ...(Number.isFinite(expanded) && {expanded}),
          }),
          exactCoverage:exact&&(reached||probe)},
        retryOn:retryByReason[reason]??null,selected,coveredIds:reached||probe?coveredIds:[],pendingWrite,timing};
    };
    const arrive=(stance: any)=>{
      const ids=live(stance);
      if (!ids.length) return false;
      coveredIds=ids;selected={id:ids[0],stance:position(stance)};
      return true;
    };
    let invRevision=0;
    const onInventory=(p: any)=>{
      if (p?.epoch!=null && p.epoch!==epoch) return;
      memory.invalidateMiningCache?.();
      if (!ex.pendingWrite) invRevision++;
    };
    const update=(p: any)=>{
      if (p.epoch!==epoch || (p.dimension!==undefined && p.dimension!==dimension) || host.dimension()!==dimension) return;
      if (p.pos) {
        base.invalidatePos?.(p.pos);
        terrain.invalidatePos?.(p.pos);
      }
      if (ex.serverBlock(p) && p.pos) triedExits.edited(p.pos);
      if (!probe && p.pos) memory.serverBlock(p);
    };
    const chunk=(p: any,load=false)=>{
      ex.invalidate(p,true,load);
      if (!p) {
        base.clearSubchunkCache?.();
        terrain.clearSubchunkCache?.();
      } else {
        const cx=Math.floor(p.x/16), cz=Math.floor(p.z/16);
        base.invalidateColumn?.(cx,cz);
        terrain.invalidateColumn?.(cx,cz);
      }
      if (probe) return;
      if (!p) { memory.edges.clear();regions?.clear();return; }
      regions?.invalidate(p);
      const cx=Math.floor(p.x/16), cz=Math.floor(p.z/16);
      for (const [k,{from,to,bounds}] of memory.edges) {
        const x0=bounds?.[0]??Math.min(from.x,to.x)-1, x1=bounds?.[3]??Math.max(from.x,to.x)+2;
        const z0=bounds?.[2]??Math.min(from.z,to.z)-1, z1=bounds?.[5]??Math.max(from.z,to.z)+2;
        if (cx>=Math.floor(x0/16) && cx<=Math.floor(x1/16) && cz>=Math.floor(z0/16) && cz<=Math.floor(z1/16)) {
          memory.edges.delete(k);
        }
      }
    };
    const onChunkLoad=(p: any)=>chunk(p,true), onChunkUnload=(p: any)=>chunk(p,false);
    const pull=()=>probe?ex.invalidate(null):ex.correct();
    const entity=()=>ex.entityChanged();
    body.on('serverBlock',update);
    body.on('serverInventory',onInventory);
    bot.on('forcedMove',pull);
    bot.on('chunkColumnLoad',onChunkLoad);bot.on('chunkColumnUnload',onChunkUnload);
    for (const e of ['entityMoved','entitySpawn','entityGone']) bot.on(e,entity);

    const buildMoves=(
      view: any,
      target: any,
      stance: any,
      moveSpec: any=spec,
      hasBreakBudget=moveSpec.maxBreak>edits.broken,
      hasPlaceBudget=moveSpec.maxPlace>edits.placed,
      goalKey?: string
    )=>{
      const supply=hasPlaceBudget ? naturalScaffolds
        .map(name=>({name,count:body.authoritativeCount?.(name)??0})).filter(s=>s.count>0) : [];
      const material=(supply.find(s=>s.name===bot.heldItem?.name)??supply[0])?.name;
      // Planning captures one immutable tool snapshot; liveCheck stays false
      // during A* so mid-search inventory updates never lock out tools.
      const rawToolSnapshot=host.toolSnapshot?.()??body.toolSnapshot?.()??null;
      const planningToolSnapshot=rawToolSnapshot
        ? {
            ...rawToolSnapshot,
            scope:rawToolSnapshot.scope?{...rawToolSnapshot.scope}:undefined,
            usableTools:Array.isArray(rawToolSnapshot.usableTools)?rawToolSnapshot.usableTools.map((u: any)=>({...u})):[],
          }
        : null;
      const toolHost=planningToolSnapshot ? {...host,toolSnapshot:()=>planningToolSnapshot} : host;
      const canSprint=ex.motion.canSprint();
      const bridgeSupply=hasPlaceBudget?scaffoldSupply(host,naturalScaffolds):[];
      const stockRevision=JSON.stringify([supply,planningToolSnapshot?.usableTools?.map((t: any)=>[t.slot,t.name,t.damage])]);
      const writeFences=verifier
        ? {has:(k: any)=>Boolean(verifier.isWriteLocked?.(k) || verifier.uncertainCells?.has(k) || base.isWriteFencedFn?.(k))}
        : (typeof base.isWriteFencedFn==='function' ? {has:(k: any)=>Boolean(base.isWriteFencedFn(k))} : undefined);
      const moves=new NavigationMovements({terrain:view,spec:moveSpec,blockPolicy,worldProfile,dimension,
        memory:scopedMemory,
        entities:new EntityIndex(bot.entities,bot.entity),scaffold:material,parkourAvailable:moveSpec.allowParkour && canSprint,
        sprintAvailable:canSprint && !host.advanceVoxel && !flatArea,
        scaffoldCount:supply.reduce((n,s)=>n+s.count,0),goal:target,miningCost:host.miningCost,
        bridgeSupply,...(goalKey!==undefined && {goalKey}),stockRevision,
        avoidDrops:host.excludedDrops?.()??[],
        placeConfirmTailMs:memory.placeConfirmTailMs,confirmedBase:ex.confirmedBase,
        oxygenLevel:ex.oxygenLevel(),airSupply:ex.motion.airSupply?.(),
        helmet:bot.inventory?.slots?.[5]??null,effects:bot.entity?.effects??null,
        lockedCells:writeFences,startPos:stance,
        toolBudget:hasBreakBudget ? navigationMiningTools(toolHost,{liveCheck:false}) : undefined,
        hasTool:(b: any)=>toolAdmits(toolHost,b,{liveCheck:false})});
      if (flatArea || goal.allowsEdge) {
        const neighbors=moves.neighbors;
        moves.neighbors=function*(from) {
          for (const edge of neighbors.call(this,from)) yield edge && permittedEdge(edge,view)?edge:null;
        };
      }
      return { moves, material };
    };
    const makePlan=(stance: any,{prefix=false,job}: Record<string, any>={})=>{
      const view=terrain.cached(), seq=ex.changeSeq, planInvRev=invRevision;
      const frozen=goal.snapshot?.()??goal;
      const goalKey=JSON.stringify([frozen.kind,frozen.intent,frozen.point,frozen.targets,frozen.journeySpec,
        frozen.directTargets?.(),frozen.revisionKey?.(),frozen.requireCover,frozen.radius,frozen.leash,
        spec.mode,spec.maxBreak,spec.maxPlace]);
      const arrivalKey=goalKey+'|arrival';
      const omitOrigin=rejectedOrigin && stanceBucket(stance)===rejectedOrigin.stance &&
        !ex.corridorChanged(rejectedOrigin.seq,rejectedOrigin.bounds) && !targetsShifted(rejectedOrigin.targets);
      const allowsMatch=(p: any,t: any)=>p.from ? !scopedMemory?.has(p.from,p,p.signature,arrivalKey,t) : !omitOrigin;
      const target={...frozen,match:(p: any,t: any)=>allowsMatch(p,t)?frozen.match(p,t):{ids:[],count:0},
        matchSteps:frozen.matchSteps && function*(p: any,t: any){ if (allowsMatch(p,t)) yield* frozen.matchSteps(p,t); }};
      const { moves, material }=buildMoves(view,target,stance,spec,spec.maxBreak>edits.broken,spec.maxPlace>edits.placed,goalKey);
      const start=startMove(moves.graph.identify(stance),spec.maxBreak-edits.broken,spec.maxPlace-edits.placed,edits.opened);
      return planner.plan(start,moves,target,{prefix,allowEditPrefix:!job,triedExit:(from: any,to: any)=>triedExit(from,to,goalKey),
        stopped:()=>job?.stopped===true,invalid:()=>ex.snapshotChanged({seq,view})}).then(plan=>{
          const reason=plan.path && goal.constraints?.checkPickupPath?.(plan.path,moves);
          return reason?{...plan,kind:'unsafe_pickup',reason,exact:false}:{...plan,goalKey,arrivalKey,material,view,seq,invRevision:planInvRev};
        });
    };
    const cancelBackground=async()=>{
      if (!background) return;
      background.stopped=true;
      const p=background.promise;
      background=null;
      await p;
    };

    let plan: any;
    const adopt=(value: any)=>{
      plan=value;stage=plan.stage;blocker=plan.blocker;
      if (Number.isFinite(plan?.offered)) {
        lastPlanStats={offered:plan.offered,admitted:plan.admitted,evicted:plan.evicted,expanded:plan.expanded};
      }
      if (plan?.reason==='search_budget') {
        lastBudgetInfo={subCause:safeSubCause(plan.subCause)??'plan_wall',
          ...(Number.isFinite(plan.offered) && {offered:plan.offered,admitted:plan.admitted,evicted:plan.evicted,expanded:plan.expanded})};
      }
      if (plan.cost!==undefined) timing.pathCostMs=plan.cost;
      if (plan.match) {
        coveredIds=plan.match.ids;
        const rawStance=plan.path.at(-1)??ex.stance()??observed;
        selected={id:coveredIds[0],stance:rawStance?position(rawStance):null};
        exact=plan.exact;
      }
    };
    const triedExit=(from: any,to: any,goalKey: any)=>triedExits.has(from,to,goalKey);
    const markPrefix=(p: any)=>{
      if (!p.progressWitness) return;
      for (const e of p.path) triedExits.remember(e.from,e,p.goalKey,ex.changeSeq,edgeCorridorBounds(e.from,e));
    };
    const snapshotTargets=()=>goal.snapshot && goal.directTargets ? goal.directTargets().map(position) : null;
    const targetsShifted=(saved: any)=>{
      if (!saved) return false;
      const liveTargets=goal.directTargets?.()??[];
      return liveTargets.length!==saved.length || liveTargets.some((p: any,idx: any)=>distance(p,saved[idx])>.5);
    };
    const rememberFailedExit=(edge: any,plan: any,scope=plan.goalKey)=>{
      const from=edge?.from;
      if (!from) return;
      const bounds=edgeCorridorBounds(from,edge);
      if (!ex.corridorChanged(plan.seq,bounds) && !memory.has(from,edge,edge.signature,scope,terrain))
        memory.remember(from,edge,edge.signature,bounds,scope,terrain);
    };
    const canSpliceSuffix=(job: any,next: any,anchorStance: any=null)=>{
      guard();
      if (!job || !next || ['invalid','discarded'].includes(next.kind)) return false;
      if (ex.pendingWrite || ex.bridgeBrake || ex.bridgeInDoubt) return false;
      if (job.broken!==edits.broken || job.placed!==edits.placed || job.opened!==edits.opened) return false;
      if (targetsShifted(job.targets)) return false;
      if (ex.snapshotChanged(next)) return false;
      if (next.invRevision!==undefined && next.invRevision!==invRevision && next.path?.some(edgeHasEdit)) return false;
      const {anchor,anchorMedium}=job;
      const first=next.path?.[0];
      if (first && (key(first.from)!==key(anchor) || (first.from.medium??'ground')!==anchorMedium)) return false;
      if (anchorStance && (key(anchorStance)!==key(anchor) ||
          (anchorStance.medium??'ground')!==anchorMedium ||
          first && anchorStance.recenter && !canEnterEdgeDirectly(anchorStance,first))) return false;
      const cellAt=terrain.at(anchor);
      if (!cellAt.loaded || cellAt.fenced || cellAt.isHazard) return false;
      if (anchorMedium==='ground') {
        const sy=terrain.surfaceAt(anchor);
        if (sy===null || Math.abs(sy-anchor.y)>1e-4 || cellAt.isWater) return false;
      } else if (anchorMedium==='water') {
        if (!cellAt.isWaterVolume || !terrain.hasBodyClearance(anchor)) return false;
      } else if (anchorMedium==='climb') {
        if (!cellAt.isClimbable || !terrain.hasBodyClearance(anchor)) return false;
      }
      return true;
    };
    const stoppedAtLivePose=(st: any)=>{
      if (!st.recenter || goal.kind==='retreat') return true;
      const p=ex.pose(), v=bot.entity.velocity??{x:0,z:0};
      const shape={width:bot.entity.width??.6,height:bot.entity.height??1.8};
      const brake=offset(p,v.x*2.25,0,v.z*2.25);
      return Math.hypot(v.x,v.z)<.045 && footprintCorridor(terrain,p,brake,shape) &&
        !ex.entities().blocksSweep(p,brake,shape.width,shape.height);
    };
    const canEnterEdgeDirectly=(st: any,edge: any)=>{
      if (!st) return false;
      if (!st.recenter) return true;
      if (!edge || key(st)!==key(edge.from) || edgeHasEdit(edge) || !eligible(edge) || ex.occupied(edge,st)) return false;
      const poseFeet={...ex.pose(),y:st.y};
      const dx=edge.x-st.x, dz=edge.z-st.z, h=Math.hypot(dx,dz);
      if (!h) return false;
      const ux=dx/h, uz=dz/h;
      const perp=Math.abs((poseFeet.x-(st.x+.5))*(-uz)+(poseFeet.z-(st.z+.5))*ux);
      if (perp>.45) return false;
      if (edge.y===st.y) return groundCorridor(terrain,poseFeet,stanceCenter(edge));
      if (edge.y<st.y) {
        const dest=stanceCenter(edge), dropLevel={...dest,y:st.y};
        return elevationCorridor(terrain,st,edge,undefined,spec.maxDropDown) &&
          sweptBodyClear(terrain,poseFeet,dropLevel,{dry:true}) &&
          sweptBodyClear(terrain,dropLevel,dest,{dry:true});
      }
      return edge.y-st.y<=.6
        ? groundCorridor(terrain,poseFeet,stanceCenter(edge))
        : Boolean(jumpCorridor(terrain,st,edge) && groundCorridor(terrain,poseFeet,stanceCenter(st)));
    };
    const canAdvance=(p: any)=>canAdvancePrefix(p,triedExit,edgeHasEdit);
    const startSuffix=()=>{
      // Edit-leg background suffix planning stays disabled to avoid double-spending edit budgets on unconfirmed terrain.
      if (probe || ctx.shortStep || ex.pendingWrite || ex.bridgeBrake || !isPrefix(plan) || plan.path?.some(edgeHasEdit)) return;
      const tail=plan.path.at(-1), anchor: Record<string, any>=position(tail), anchorMedium=tail.medium??'ground';
      if (!['ground','water'].includes(anchorMedium)) return;
      anchor.medium=anchorMedium;
      const job: Record<string, any>={stopped:false,anchor,anchorMedium,
        broken:edits.broken,placed:edits.placed,opened:edits.opened,targets:snapshotTargets()};
      job.promise=makePlan(anchor,{prefix:true,job})
        .then(value=>({value}),error=>({error})).then(result=>job.result=result);
      background=job;
    };
    const sliceRun=(path: any,i: any,pred: any)=>{
      let endIdx=i+1;
      while (!flatArea && endIdx<path.length && pred(path[endIdx])) endIdx++;
      return path.slice(i,endIdx);
    };
    let steppedSinceLastOsc=false, localRepairs=0, isRepairedPlan=false, repairEndIdx=0;
    async function execute() {
      let departure: any;
      const reject=(reason: any,edge: any,from: any,index=0)=>{
        ex.clear();
        return {reason,edge,from,departure,index};
      };
      let commitmentChecked=false;
      const execTargets=snapshotTargets();
      let edgesSinceTargetCheck=0;
      for (let i=0;i<(plan.path?.length??0);) {
        guard();
        if (execTargets && ++edgesSinceTargetCheck>=4) {
          edgesSinceTargetCheck=0;
          const liveTargets=goal.directTargets?.()??[];
          if (liveTargets.length!==execTargets.length || liveTargets.some((p: any,idx: any)=>distance(p,execTargets[idx])>=2.0)) {
            return reject('changed',plan.path[i],ex.stance(),i);
          }
        }
        const stepStart=i;
        const edge=plan.path[i], from=ex.stance();
        departure=ex.pose();
        if (!from || key(from)!==key(edge.from) || (from.medium??'ground')!==(edge.requiredSupport?.medium??edge.from.medium??'ground') ||
            (from.recenter && goal.kind!=='retreat' && !canEnterEdgeDirectly(from,edge)))
          return reject('changed',edge,from,i);
        try {
          const checkPlan=()=>{
            if (ex.snapshotChanged(plan,i))
              throw new NavigationStop('changed');
          };
          checkPlan();
          if (!permittedEdge(edge,terrain)) return reject('changed',edge,from,i);
          if (!commitmentChecked && edgeHasEdit(edge)) {
            const allowedPrefixEdit=isAllowedPrefixEditWitness(plan);
            if (plan.invRevision!==invRevision || plan.kind!=='goal' && !allowedPrefixEdit)
              return reject('changed',edge,from,i);
            const commitment=new Map();
            for (const e of plan.path.slice(i)) if (e.toPlace?.length) {
              if (plan.kind!=='goal' && plan.safePlacePrefix!==true) return reject('changed',edge,from,i);
              const name=e.material??plan.material;
              commitment.set(name,(commitment.get(name)??0)+e.toPlace.length);
            }
            for (const [material,count] of commitment) if (body.authoritativeCount(material)<count)
              return reject('missing_scaffold',edge,from,i);
            commitmentChecked=true;
          }
          const occupied=ex.occupied(edge,from);
          const continuousDry=!host.advanceVoxel && eligible(edge) && !occupied &&
            (edge.y===from.y ? groundCorridor(terrain,{...ex.pose(),y:from.y},stanceCenter(edge)) :
              elevationCorridor(terrain,from,edge,undefined,spec.maxDropDown));
          const continuousWater=!host.advanceVoxel && eligibleWater(edge) && !occupied &&
            waterCorridor(terrain,ex.pose(),stanceCenter(edge));
          verifiedSegment();
          const makeContinuation=(pred: any)=>(tail: any,joins: any)=>{
            const job=background, next=job?.result?.value, first=next?.path?.[0];
            if (flatArea || plan.kind!=='prefix' || i!==plan.path.length ||
                !['goal','prefix','failure'].includes(next?.kind) || !first || !pred(first) ||
                key(first.from)!==key(tail)) return;
            if (next.kind!=='goal' && !canAdvance(next)) return;
            if (!canSpliceSuffix(job,next) || !joins(first)) return;
            const more=sliceRun(next.path,0,pred);
            if (!more.length) return;
            markPrefix(plan);
            background=null;adopt(next);i=more.length;
            startSuffix();
            return more;
          };
          if (continuousDry) {
            steppedSinceLastOsc=true;
            const chainStart=i;
            const chain=sliceRun(plan.path,i,eligible);
            i+=chain.length;
            const r=await ex.motion.followGround(chain,from,plan.kind==='prefix'?{takeContinuation:makeContinuation(eligible)}:{});
            if (!r.reached) {
              const failedEdge=chain[r.index??0]??edge;
              const failedIdx=plan.path?.[chainStart+(r.index??0)]===failedEdge
                ? chainStart+(r.index??0)
                : Math.max(0,plan.path?.indexOf(failedEdge)??chainStart);
              return reject(r.reason,failedEdge,ex.stance()??from,failedIdx);
            }
          } else if (continuousWater) {
            steppedSinceLastOsc=true;
            const chainStart=i;
            const chain=sliceRun(plan.path,i,eligibleWater);
            i+=chain.length;
            const nextEdge=plan.path[i];
            const clearAfter=!nextEdge || edgeHasEdit(nextEdge) || Boolean(nextEdge.parkour) || nextEdge.medium!=='water';
            const r=await ex.followWater(chain,from,{
              ...(plan.kind==='prefix' && {takeContinuation:makeContinuation(eligibleWater)}),
              clearAfter,
            });
            if (!r.reached) {
              const failedEdge=chain[r.index??0]??edge;
              const failedIdx=plan.path?.[chainStart+(r.index??0)]===failedEdge
                ? chainStart+(r.index??0)
                : Math.max(0,plan.path?.indexOf(failedEdge)??chainStart);
              return reject(r.reason,failedEdge,ex.stance()??from,failedIdx);
            }
          } else {
            steppedSinceLastOsc=true;
            const prevEdge=i>0?plan.path[i-1]:null, nextEdge=plan.path[i+1];
            const dryStep=!edgeHasEdit(edge) && !edge.parkour;
            const clearBefore=!dryStep || !prevEdge || edgeHasEdit(prevEdge) || Boolean(prevEdge.parkour) ||
              eligible(prevEdge) || prevEdge.medium!==edge.medium || occupied;
            const clearAfter=!dryStep || !nextEdge || edgeHasEdit(nextEdge) || Boolean(nextEdge.parkour) ||
              eligible(nextEdge) || nextEdge.medium!==edge.medium;
            await ex.step(edge,from,edge.material??plan.material,checkPlan,{clearBefore,clearAfter});
            i++;
          }
        } catch(err: any) {
          await ex.clear();
          if (!transient.has(err.reason) || ex.pendingWrite) throw err;
          return {reason:err.reason,edge,from,departure,index:stepStart};
        }
        const st=ex.stance(), nextEdge=plan.path[i], landed=plan.path[i-1];
        const okAtStance=st && key(st)===key(landed) && (st.medium??'ground')===(landed.completionCondition??landed.medium??'ground');
        if (!okAtStance) return reject('changed',landed,from,i-1);
        if (edgeHasEdit(edge)) regions?.observe(edge.from,edge);
        if (st.recenter && goal.kind!=='retreat' &&
            !(nextEdge ? canEnterEdgeDirectly(st,nextEdge) : plan.kind==='prefix' || stoppedAtLivePose(st))) {
          if (!await ex.motion.recenter(st) || flatArea && !flatArea(ex.pose()))
            return reject(flatArea ? 'no_stance' : 'recenter_failed',landed,st,i-1);
        }
        if (!isRepairedPlan || i>=repairEndIdx) {
          localRepairs=0;
          isRepairedPlan=false;
        }
        frontier=observed=ex.pose();
      }
      return null;
    }

    const tryLocalRepair=async(failed: any,currentPlan: any,failIndex: number)=>{
      if (
        probe ||
        flatArea ||
        ex.pendingWrite ||
        ex.bridgeBrake ||
        ex.confirmedBase ||
        !['changed','blocked_entity','stuck'].includes(failed?.reason) ||
        localRepairs>=2 ||
        !Array.isArray(currentPlan?.path) ||
        failIndex<0 ||
        currentPlan.path.length<=failIndex+1 ||
        currentPlan.path[failIndex]?.bridge ||
        currentPlan.path[failIndex]?.foothold ||
        currentPlan.path[failIndex]?.parkour
      ) {
        return null;
      }
      const failedEdge=currentPlan.path[failIndex];
      if (
        failed?.reason!=='blocked_entity' &&
        failedEdge?.from &&
        !ex.corridorChanged(currentPlan.seq,edgeCorridorBounds(failedEdge.from,failedEdge)) &&
        failed?.departure &&
        distance(ex.pose(),failed.departure)<=.2
      ) {
        return null;
      }
      if (ex.motion.hazard()) return null;
      const liveStance=ex.stance();
      if (!liveStance) return null;

      interface RejoinCandidate {
        joinIdx: number;
        pos: { x: number; y: number; z: number };
        medium: string;
        suffixBroken: number;
        suffixPlaced: number;
        suffixOpened: number;
        suffixMaterials: Map<string, number>;
      }
      const rawSlice=currentPlan.path.slice(failIndex+1,Math.min(currentPlan.path.length,failIndex+5));
      const validCands: RejoinCandidate[]=[];
      for (let offsetIdx=0;offsetIdx<rawSlice.length;offsetIdx++) {
        const cand=rawSlice[offsetIdx];
        const joinIdx=failIndex+1+offsetIdx;
        if (cand.bridge || cand.foothold || currentPlan.path[joinIdx+1]?.bridge || currentPlan.path[joinIdx+1]?.foothold) continue;
        const med=cand.medium ?? 'ground';
        const b=terrain.at(cand);
        if (!b || !b.loaded || b.fenced || b.isHazard) continue;
        if (med==='ground') {
          const sy=terrain.surfaceAt(cand);
          if (sy===null || Math.abs(sy-cand.y)>1e-4 || b.isWater) continue;
        } else if (med==='water') {
          if (!b.isWaterVolume || !terrain.hasBodyClearance(cand)) continue;
        } else if (med==='climb') {
          if (!b.isClimbable || !terrain.hasBodyClearance(cand)) continue;
        } else {
          continue;
        }
        let suffixBroken=0, suffixPlaced=0, suffixOpened=0;
        const suffixMaterials=new Map<string, number>();
        for (const e of currentPlan.path.slice(joinIdx+1)) {
          suffixBroken+=e.toBreak?.length ?? 0;
          suffixPlaced+=e.toPlace?.length ?? 0;
          suffixOpened+=e.toUse?.length ?? 0;
          if (e.toPlace?.length) {
            const matName=e.material ?? currentPlan.material;
            if (matName) suffixMaterials.set(matName,(suffixMaterials.get(matName)??0)+e.toPlace.length);
          }
        }
        if ((suffixBroken+suffixPlaced+suffixOpened)>0 && currentPlan.invRevision!==invRevision) continue;
        validCands.push({
          joinIdx,
          pos:{ x:cand.x, y:cand.y, z:cand.z },
          medium:med,
          suffixBroken,
          suffixPlaced,
          suffixOpened,
          suffixMaterials,
        });
      }
      if (!validCands.length) return null;

      const minSuffixBroken=Math.min(...validCands.map(c=>c.suffixBroken));
      const minSuffixPlaced=Math.min(...validCands.map(c=>c.suffixPlaced));
      const allowRepairEdits=currentPlan.kind==='goal' || isAllowedPrefixEditWitness(currentPlan);
      const maxLocalBreak=allowRepairEdits ? Math.max(0,spec.maxBreak-edits.broken-minSuffixBroken) : 0;
      const maxLocalPlace=allowRepairEdits ? Math.max(0,spec.maxPlace-edits.placed-minSuffixPlaced) : 0;

      const repairView=terrain.cached(), repairSeq=ex.changeSeq, repairInvRev=invRevision;
      const repairSpec=routeSpec({
        ...spec,
        maxBreak:maxLocalBreak,
        maxPlace:maxLocalPlace,
        searchTimeoutMs:30,
        firstSegmentMs:30,
      });
      const candById=new Map<string, RejoinCandidate>();
      const goalTargets=validCands.map(c=>{
        const id=String(c.joinIdx);
        candById.set(id,c);
        return { id, ref:c.pos, geometry:{ radius:0 } };
      });
      const compiled=navigationGoal(
        new GoalSet({ kind:'point', selection:'first', targets:goalTargets }),
        repairView
      );
      const repairGoal: Record<string, unknown>={
        ...compiled,
        ...(goal.forbidsEdit && { forbidsEdit:goal.forbidsEdit }),
        ...(goal.editExcluded && { editExcluded:goal.editExcluded }),
        ...(goal.allowsEdge && { allowsEdge:goal.allowsEdge }),
      };
      const finalRepairGoal=goal.leash ? Goals.withLeash(repairGoal,goal.leash) : repairGoal;
      const { moves:repairMoves, material:repairMaterial }=buildMoves(
        repairView,
        finalRepairGoal,
        liveStance,
        repairSpec,
        maxLocalBreak>0,
        maxLocalPlace>0,
        currentPlan.goalKey
      );
      const repairStart=startMove(
        repairMoves.graph.identify(liveStance),
        maxLocalBreak,
        maxLocalPlace,
        edits.opened
      );
      const repairPlanner=new TripPlanner({
        spec:repairSpec,
        timing,
        now,
        guard:()=>guard('search_budget'),
        deadlineMs:end,
        regions:null,
      });
      const detourPlan=await awaitPlan(()=>repairPlanner.plan(repairStart,repairMoves,finalRepairGoal,{
        prefix:false,
        stopped:()=>false,
        invalid:()=>ex.snapshotChanged({ seq:repairSeq, view:repairView }),
      }));
      if (!detourPlan || detourPlan.kind!=='goal') return null;

      const detourTail=detourPlan.path.at(-1) ?? liveStance;
      let matchedCand: RejoinCandidate | null=null;
      for (const id of detourPlan.match?.ids ?? []) {
        const cand=candById.get(String(id));
        if (cand && stanceBucket(detourTail)===stanceBucket(currentPlan.path[cand.joinIdx])) {
          matchedCand=cand;
          break;
        }
      }
      if (!matchedCand) {
        for (const cand of validCands) {
          if (stanceBucket(detourTail)===stanceBucket(currentPlan.path[cand.joinIdx])) {
            matchedCand=cand;
            break;
          }
        }
      }
      if (!matchedCand) return null;

      let detourBroken=0, detourPlaced=0, detourOpened=0;
      const totalPlaceMaterials=new Map(matchedCand.suffixMaterials);
      for (const e of detourPlan.path) {
        detourBroken+=e.toBreak?.length ?? 0;
        detourPlaced+=e.toPlace?.length ?? 0;
        detourOpened+=e.toUse?.length ?? 0;
        if (e.toPlace?.length) {
          const matName=e.material ?? repairMaterial;
          if (matName) totalPlaceMaterials.set(matName,(totalPlaceMaterials.get(matName)??0)+e.toPlace.length);
        }
      }
      if (edits.broken+detourBroken+matchedCand.suffixBroken>spec.maxBreak) return null;
      if (edits.placed+detourPlaced+matchedCand.suffixPlaced>spec.maxPlace) return null;
      if (
        (detourBroken+detourPlaced+detourOpened+matchedCand.suffixBroken+matchedCand.suffixPlaced+matchedCand.suffixOpened)>0 &&
        (invRevision!==repairInvRev || currentPlan.invRevision!==invRevision)
      ) {
        return null;
      }
      for (const [matName,count] of totalPlaceMaterials) {
        if ((body.authoritativeCount?.(matName)??0)<count) return null;
      }
      if (goal.allowsEdge && !detourPlan.path.every((e: any)=>goal.allowsEdge(e))) return null;
      if (ex.snapshotChanged({ seq:repairSeq, view:repairView })) return null;

      const splicedPath=[...detourPlan.path,...currentPlan.path.slice(matchedCand.joinIdx+1)];
      if (!splicedPath.length) return null;
      return {
        plan:{
          ...currentPlan,
          path:splicedPath,
          seq:repairSeq,
          view:repairView,
          invRevision:repairInvRev,
          material:repairMaterial ?? currentPlan.material,
          _pathBoxes:undefined,
          _pathCols:undefined,
          _pathLoaded:undefined,
        },
        repairEndIdx:detourPlan.path.length,
      };
    };

    let graceTimer: any=null;
    const timer=Number.isFinite(end)?setTimeout(()=>{
      const grace=resolvePendingWriteGraceMs(ex,now(),MOVE_TIMEOUT_CONFIRM_GRACE_MS);
      if (grace>0) {
        graceTimer=setTimeout(()=>deadline.abort(),grace);
      } else {
        deadline.abort();
      }
    },Math.max(0,end-now())):null;
    try {
      guard();
      if (goal.escape) {
        const hazard=ex.motion.hazard();
        if (hazard!==goal.escape) {
          if (goal.escape==='drowning' && hazard===null && ex.motion.waterCell() &&
              !isStableWaterExit(terrain,bot.entity,ex.motion)) {
            if (probe) return result(false,null,ex.motion.findHazardExit('drowning')?'route_available':'no_escape');
            return await ex.motion.escape('drowning') ? result(true) : result(false,'hazard');
          }
          return result(false,'hazard_changed');
        }
        if (probe) return result(false,null,ex.motion.findHazardExit(hazard)?'route_available':'no_escape');
        return await ex.motion.escape(hazard) ? result(true) : result(false,'hazard');
      }
      let directTried=false,prevRoundSig=null,scaffoldSyncTried=false,recenterFails=0;
      let prevRoundTargets=snapshotTargets();
      let oscBaselineRecorded=false;
      const oscillation=new GlobalOscillationWatchdog({maxStagnantRounds:4});
      const directArrived=(!flatArea && (goal.selection!=='max_coverage' || goal.maxCoverage===1))
        ? (st: any)=>Boolean(st && stoppedAtLivePose(st) && (!goal.prefersCover?.() || goal.isOccluded?.(st,terrain)) && live(st).length)
        : undefined;
      for (let round=0;round<64;round++) {
        guard();
        if (edits.broken + edits.placed + edits.opened > 0 || ex.changeSeq > 0) {
          goal.invalidatePreScreen?.();
        }
        const hazard=ex.motion.hazard();
        if (hazard && (flatArea || probe || !await ex.motion.escape(hazard))) return result(false,'hazard');
        if (flatArea && !flatArea(ex.pose())) return result(false,'no_stance');
        let stance=ex.stance();
        if (!probe && !stance) {
          const settleTicks=goal.kind==='retreat'?12:14;
          let stallTicks=0, groundedTicks=0, prevY=ex.pose().y;
          for (let i=0;!stance && i<settleTicks;i++) {
            if (bot.entity.onGround!==false) {
              if (++groundedTicks>5) break;
            }
            await ex.tick(); stance=ex.stance();
            if (stance) break;
            if (goal.kind==='retreat') {
              const curY=ex.pose().y, nextVy=bot.entity.velocity?.y??0;
              if (Math.abs(curY-prevY)<1e-4 && Math.abs(nextVy)<1e-3) {
                if (++stallTicks>=2) break;
              } else {
                stallTicks=0;
              }
              prevY=curY;
            }
          }
          if (!stance && bot.entity.onGround!==false && !flatArea) {
            await ex.recover(cell(ex.pose()),null).catch(()=>{});
            stance=ex.stance();
          }
        }
        if (!stance) {
          const atPose=terrain.at(ex.pose());
          return atPose.fenced ? result(false,'write_fence') :
            atPose.loaded ? result(false,'no_stance','start_unsettled') : result(false,'unloaded');
        }
        const curTargets=snapshotTargets();
        const targetMoved=prevRoundTargets && curTargets &&
          (curTargets.length!==prevRoundTargets.length || curTargets.some((p: any,idx: any)=>distance(p,prevRoundTargets[idx])>=1.5));
        if (targetMoved) {
          directTried=false;
          oscBaselineRecorded=false;
          prevRoundTargets=curTargets;
        }
        const tKeys=curTargets?.map(key).join(';')??'';
        const roundSig=`${stanceBucket(stance)}|${ex.changeSeq}|${edits.broken},${edits.placed},${edits.opened}|${invRevision}|${memory.edges.size}|${Number(Boolean(rejectedOrigin))}|${tKeys}`;
        if (!plan && roundSig===prevRoundSig)
          return result(false,'search_budget','search_budget',{...lastBudgetInfo,subCause:'round_limit'});
        prevRoundSig=roundSig;
        if (!probe) {
          const curH=goal.lowerBound ? goal.lowerBound(stance) : (goal.heuristic?.(stance) ?? 0);
          if (!oscBaselineRecorded) {
            oscillation.record(stance,curH,edits.broken+edits.placed+edits.opened);
            oscBaselineRecorded=true;
          } else if (steppedSinceLastOsc) {
            steppedSinceLastOsc=false;
            const osc=oscillation.record(stance,curH,edits.broken+edits.placed+edits.opened);
            if (osc.oscillating) {
              return result(false,'oscillation_loop','oscillation_loop',{...lastBudgetInfo,subCause:'round_limit'});
            }
          }
        }
        frontier=observed=ex.pose();
        const deferExposedForCover=goal.kind==='retreat' && goal.prefersCover?.() && !goal.isOccluded?.(stance,terrain) && !coverTried;
        if (deferExposedForCover) coverTried=true;
        if (!deferExposedForCover && stoppedAtLivePose(stance) &&
            (goal.selection==='first' || probe && goal.selection==='work_local' || goal.maxCoverage===1 ||
              live(stance).length>=goal.upperBound(terrain)) &&
            arrive(stance)) return result(true);

        if (!directTried && (goal.selection!=='max_coverage' || goal.maxCoverage===1) &&
            ['pickup','engage','retreat'].includes(goal.kind)) {
          directTried=true;timing.directAttempts++;
          const aim=directAim(ex,goal,stance,{avoidDrops:host.excludedDrops?.()??[]});
          if (aim) {
            if (probe) {
              coveredIds=goal.liveIds({...bot.entity,position:aim.aim},aim,terrain);
              selected={id:coveredIds[0],stance:position(aim)};
              return result(false,null,'route_available');
            }
            verifiedSegment();
            steppedSinceLastOsc=true;
            const r=await ex.motion.followGround([aim],stance,{direct:true,arrived:directArrived});
            if (r.reached && ex.stance() && (!goal.prefersCover?.() || goal.isOccluded?.(ex.stance(),terrain)) && arrive(ex.stance())) {
              frontier=ex.pose();return result(true);
            }
            lastReason=r.reason??lastReason;
            if (r.reason==='correction') { prevRoundSig=null;continue; }
            stance=ex.stance()??stance;
          }
        }
        if (!plan) plan=await awaitPlan(()=>makePlan(stance,{prefix:!probe && !ctx.shortStep && !ex.confirmedBase}));
        if (plan.kind==='invalid') { plan=null;continue; }
        if (plan.kind==='discarded') return result(false,'interrupted');
        if (!probe && plan.kind==='prefix' && !canAdvance(plan)) {
          plan=await awaitPlan(()=>makePlan(stance));
          if (plan.kind==='invalid') { plan=null;continue; }
          if (plan.kind==='discarded') return result(false,'interrupted');
        }
        adopt(plan);
        if (plan.kind==='unsafe_pickup') return result(false,plan.reason);
        if (probe) {
          if (plan.kind==='failure') {
            const pDiag=plan.reason==='search_budget' ? {
              subCause:safeSubCause(plan.subCause)??lastBudgetInfo?.subCause??'plan_wall',
              offered:plan.offered??lastBudgetInfo?.offered, admitted:plan.admitted??lastBudgetInfo?.admitted,
              evicted:plan.evicted??lastBudgetInfo?.evicted, expanded:plan.expanded??lastBudgetInfo?.expanded,
            } : null;
            return result(false,plan.reason,plan.reason,pDiag);
          }
          return result(false,null,plan.path?.some(edit)?'edit_candidate':'route_available');
        }
        if (!scaffoldSyncTried && spec.maxPlace>edits.placed && host.refreshScaffolds &&
            (plan.reason==='missing_scaffold' || plan.path?.some((e: any)=>e.toPlace?.length))) {
          scaffoldSyncTried=true;
          if (await host.refreshScaffolds(ex.ctx)) { plan=null;prevRoundSig=null;continue; }
        }
        if (plan.kind==='failure' && !canAdvance(plan)) plan={...plan,path:undefined};
        const firstEdge=plan.path?.[0];
        if (firstEdge && stance.recenter && goal.kind!=='retreat' && !canEnterEdgeDirectly(stance,firstEdge)) {
          if (ex.snapshotChanged(plan)) { plan=null;continue; }
          if (!await ex.motion.recenter(stance) || flatArea && !flatArea(ex.pose())) {
            if (!flatArea && recenterFails < 1) {
              recenterFails++;
              await ex.recover(stance, firstEdge).catch(() => {});
              prevRoundSig=null;plan=null;continue;
            }
            return result(false,'no_stance','start_unsettled');
          }
        }
        startSuffix();
        const failed=await execute();
        if (failed) {
          await ex.clear();
          await cancelBackground();
          lastReason=failed.reason;
          if (failed.reason==='no_stance') return result(false,'no_stance','start_unsettled');
          if (failed.reason==='recenter_failed') {
            if (recenterFails < 2) {
              recenterFails++;
              await ex.recover(failed.from ?? stance, failed.edge).catch(() => {});
              prevRoundSig=null;plan=null;continue;
            }
            return result(false,'no_stance','start_unsettled');
          }
          if (failed.edge.bridge && ex.bridgeBrake || !transient.has(failed.reason)) return result(false,failed.reason);
          const repaired=await tryLocalRepair(failed,plan,failed.index??0);
          if (repaired) {
            localRepairs++;
            isRepairedPlan=true;
            repairEndIdx=repaired.repairEndIdx;
            plan=repaired.plan;
            prevRoundSig=null;
            continue;
          }
          if (!recovered && failed.reason==='stuck' && failed.from && !failed.edge.parkour && !flatArea && !goal.allowsEdge) {
            recovered=true;
            const before=ex.pose();
            await ex.recover(failed.from,failed.edge);
            if (distance(ex.pose(),before)>.08) { prevRoundSig=null;plan=null;continue; }
          }
          if (failed.reason==='correction' && !failed.edge.parkour) {
            const {edge}=failed, id=memory.id(edge.from,edge,plan.goalKey);
            const seq=correctedExits.get(id);
            if (seq===undefined || ex.corridorChanged(seq,edgeCorridorBounds(edge.from,edge))) {
              correctedExits.set(id,ex.changeSeq);
              prevRoundSig=null;plan=null;continue;
            }
          }
          if (failed.reason==='changed' && distance(ex.pose(),failed.departure)>.2) {
            prevRoundSig=null;plan=null;continue;
          }
          if (!failed.from?.recenter || failed.reason!=='changed') rememberFailedExit(failed.edge,plan);
          isRepairedPlan=false;
          plan=null;continue;
        }
        localRepairs=0;
        isRepairedPlan=false;
        if (plan.kind==='prefix' || plan.kind==='failure' && plan.path?.length) markPrefix(plan);
        if (plan.kind!=='failure' || plan.path?.length) lastReason=null;
        if (plan.kind==='failure') {
          // Replan only when the committed segment revealed new geometry.
          if (plan.reason==='unloaded' && plan.path?.length && ex.changeSeq!==plan.seq) {
            plan=null;continue;
          }
          const curAfter=ex.stance();
          if (goal.kind==='retreat' && goal.prefersCover?.() && !goal.requireCover && curAfter && arrive(curAfter)) {
            frontier=ex.pose(); return result(true);
          }
          if (plan.reason==='search_budget' && plan.subCause!=='trip_deadline' && plan.path?.length && curAfter) {
            plan=null;continue;
          }
          const noRoute=plan.reason==='no_stance' || plan.reason==='no_path';
          const fallback=noRoute && lastReason!=='changed' ? lastReason : null;
          const reason=fallback==='stuck'?plan.reason:fallback??plan.reason;
          const budgetDiag=reason==='search_budget' ? {
            subCause:safeSubCause(plan.subCause)??lastBudgetInfo?.subCause??'plan_wall',
            offered:plan.offered??lastBudgetInfo?.offered,
            admitted:plan.admitted??lastBudgetInfo?.admitted,
            evicted:plan.evicted??lastBudgetInfo?.evicted,
            expanded:plan.expanded??lastBudgetInfo?.expanded,
          } : null;
          return result(false,reason,fallback==='stuck'?'stalled':reason==='no_stance'?'no_goal_stance':reason,budgetDiag);
        }
        if (plan.kind==='prefix') {
          if (!background) { plan=null; continue; }
          const job=background;
          const {value,error}=await awaitPlan(()=>job.promise);
          background=null;
          if (error) throw error;
          plan=value && (!(value.kind==='failure' && value.reason==='search_budget') || canAdvance(value)) &&
            canSpliceSuffix(job,value,ex.stance()) ? value : null;
          continue;
        }
        const st=ex.stance();
        if (st && stoppedAtLivePose(st) && arrive(st)) { frontier=ex.pose();return result(true); }
        if (st) {
          const aim=directAim(ex,goal,st,{fine:true,avoidDrops:host.excludedDrops?.()??[]});
          if (aim) {
            steppedSinceLastOsc=true;
            const r=await ex.motion.followGround([aim],st,{direct:true,arrived:directArrived});
            if (r.reached && ex.stance() && arrive(ex.stance())) { frontier=ex.pose();return result(true); }
          }
          // The edge was traversable; suppress only its failed terminal match.
          rememberFailedExit(plan.path?.at(-1),plan,plan.arrivalKey);
          rejectedOrigin={stance:stanceBucket(st),seq:ex.changeSeq,bounds:edgeCorridorBounds(st,st),targets:snapshotTargets()};
        }
        plan=null;
      }
      return result(false,lastReason??'search_budget',lastReason??'search_budget',
        (!lastReason || lastReason==='search_budget') ? {...(lastBudgetInfo??lastPlanStats??{}),subCause:lastBudgetInfo?.subCause??'round_limit'} : null);
    } catch(err: any) {
      if (err.details?.dispatch==='notSent' && err.details.reason==='write_fence') return result(false,'write_fence');
      if (expired() && !ctx.signal?.aborted && !(err instanceof NavigationStop && err.reason==='search_budget'))
        return result(false,'move_timeout');
      if (err.code==='UNCONFIRMED_EFFECT') return result(false,'unconfirmed_edit');
      if (err instanceof NavigationStop) {
        return result(false,err.reason,err.reason,err.reason==='search_budget'
          ? {...(lastBudgetInfo??lastPlanStats??{}),subCause:'trip_deadline'}
          : null);
      }
      if (!probe && err instanceof ContractError && ['PROTECTED_REGION','POLICY_DENIED'].includes(err.code)) return result(false,'zone_denied');
      if (ctx.signal?.aborted || ['INTERRUPTED','EPOCH_STALE','NOT_CONNECTED'].includes(err.code)) return result(false,'interrupted');
      if (err.code==='NO_PLACEMENT_POSE') return result(false,'no_stance','no_pose');
      throw err;
    } finally {
      clearTimeout(timer as any);
      if (graceTimer) clearTimeout(graceTimer);
      try { if (!probe) ex.clear(); } catch { /* Controls may already be disconnected. */ }
      try {
        await cancelBackground();
      } finally {
        body.off('serverBlock',update);body.off('serverInventory',onInventory);bot.off('forcedMove',pull);
        bot.off('chunkColumnLoad',onChunkLoad);bot.off('chunkColumnUnload',onChunkUnload);
        for (const e of ['entityMoved','entitySpawn','entityGone']) bot.off(e,entity);
      }
    }
  }
}
