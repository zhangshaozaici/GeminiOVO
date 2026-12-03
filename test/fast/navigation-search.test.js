import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { AStar, IndexedMinHeap, searchPath } from '../../dist/body/navigation/search.js';
import { TripPlanner } from '../../dist/body/navigation/planner.js';
import { NavigationMovements, routeSpec, startMove } from '../../dist/body/navigation/movements.js';
import { Goals, GoalSet, navigationGoal } from '../../dist/body/navigation/goals.js';
import { budgetRank, localEditSignature, pruneStanceBucket, routeDominates, stanceBucket, stanceKey } from '../../dist/body/navigation/stance-graph.js';
import { TerrainView } from '../../dist/body/navigation/terrain.js';
import { NavigationEngine } from '../../dist/body/navigation/engine.js';
import { JourneyExits, TripMemory } from '../../dist/body/navigation/stuck-watchdog.js';
import { RegionGraph } from '../../dist/body/navigation/region-graph.js';
import { PlacementVerifier } from '../../dist/body/placement-verifier.js';
import { BlockWritePolicy } from '../../dist/policy/block-write-policy.js';

test('parkour and long jumps default on, bridge/pillar default by mode, and incoming velocity never forks an A* stance',()=>{
  const s={x:2,y:64,z:3,medium:'ground'};
  assert.equal(stanceKey({...s,velocity:{x:0,y:0,z:0}}),stanceKey({...s,velocity:{x:.2,y:.1,z:0}}));
  assert.notEqual(stanceKey(s),stanceKey({...s,medium:'water'}));
  for (const cfg of [{},'wilderness',{allowLongParkour:1}]) {
    const spec=routeSpec(cfg);
    assert.equal(spec.allowParkour,true);assert.equal(spec.allowLongParkour,true);
  }
  const safeSpec=routeSpec('safe'), wildSpec=routeSpec('wilderness');
  assert.deepEqual([safeSpec.allowBridge,safeSpec.allowPillar],[false,false]);
  assert.deepEqual([wildSpec.allowBridge,wildSpec.allowPillar,wildSpec.maxBreak,wildSpec.maxPlace],[true,true,16,16]);
  assert.equal(routeSpec({mode:'wilderness',maxBreak:99,maxPlace:99}).maxBreak,32);
  assert.equal(routeSpec({mode:'wilderness',maxPlace:99}).maxPlace,32);
  assert.equal(routeSpec({allowParkour:false}).allowParkour,false);
  assert.equal(routeSpec({allowLongParkour:false}).allowLongParkour,false);
  assert.equal(routeSpec({mode:'wilderness',allowBridge:false,allowPillar:false}).allowBridge,false);
});

test('indexed heap orders the four-node regression and decreases keys without scanning',()=>{
  const heap=new IndexedMinHeap();
  [1,3,2,4].forEach(priority=>heap.set({key:priority,priority}));
  assert.deepEqual(Array.from({length:4},()=>heap.pop().priority),[1,2,3,4]);
  let comparisons=0;
  const big=new IndexedMinHeap((a,b)=>{comparisons++;return a.priority-b.priority;});
  for (let i=0;i<4096;i++) big.set({key:i,priority:i});
  comparisons=0;
  big.set({key:4095,priority:-1});
  assert.ok(comparisons<=1+Math.log2(4096),comparisons);
  assert.equal(big.pop().key,4095);
  assert.deepEqual(Array.from({length:4095},()=>big.pop().key),Array.from({length:4095},(_,i)=>i));
});

const solve=(graph,from,to,estimate)=>{
  const search=new AStar({start:{hash:from},heuristic:n=>estimate(n.hash),
    neighbors:p=>graph[p.hash].map(([hash,cost])=>({hash,cost}))});
  for (;;) {
    const q=search.next();
    if (q.status==='exhausted') return {cost:Infinity,path:[],search};
    if (q.node?.key===to) return {cost:q.node.g,path:searchPath(q.node).map(p=>p.hash),search};
  }
};

test('A* reopens closed labels under an admissible inconsistent heuristic',()=>{
  const graph={s:[['a',3],['b',1]],a:[['g',3]],b:[['a',1]],g:[]};
  const r=solve(graph,'s','g',k=>k==='b'?4:0);
  assert.equal(r.cost,5);
  assert.deepEqual(r.path,['b','a','g']);
  assert.equal(r.search.reopened,1);
});

// Independent O(V²) oracle; no heap, heuristics, or code shared with A*.
function dijkstra(graph,from,to) {
  const remain=new Set(graph.keys()), distances=graph.map(()=>Infinity);
  distances[from]=0;
  while (remain.size) {
    let u;
    for (const n of remain) if (u===undefined || distances[n]<distances[u]) u=n;
    if (u===to || distances[u]===Infinity) return distances[to];
    remain.delete(u);
    for (const [v,cost] of graph[u]) distances[v]=Math.min(distances[v],distances[u]+cost);
  }
}

test('reopening A* matches Dijkstra on bounded directed graphs including disconnected goals',()=>{
  let seed=7963;
  const random=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32);
  let unreachable=0;
  for (let i=0;i<80;i++) {
    const graph=Array.from({length:16},(_,u)=>Array.from({length:16},(_,v)=>v)
      .filter(v=>v!==u && random()<.13).map(v=>[v,Math.floor(random()*12)]));
    const exact=graph.map((_,n)=>dijkstra(graph,n,15));
    const relaxed=exact.map(n=>Number.isFinite(n)?Math.floor(random()*(n+1)):0);
    const r=solve(graph,0,15,v=>relaxed[v]);
    assert.equal(r.cost,exact[0]);
    if (r.cost===Infinity) unreachable++;
  }
  assert.ok(unreachable>0);
});

test('within and work_local can commit a mixed dry approach, never a dry tail behind an unsafe edge',async()=>{
  const start={x:0,y:64,z:0,medium:'ground',hash:'0'};
  async function run(kind,firstEdge={},prefix=true) {
    let ms=0;
    const clock=()=>ms, timing={cpuMs:0,maxSliceMs:0,slices:0,expanded:0,searches:0,prefixes:0};
    const planner=new TripPlanner({timing,guard(){},now:clock,spec:routeSpec({firstSegmentMs:2})});
    planner.clock=clock;
    const goal=kind==='point'?Goals.within({x:8.5,y:64,z:.5},.75):
      {kind:'face',selection:'work_local',lowerBound:p=>Math.max(0,7-p.x),heuristic:p=>Math.max(0,7-p.x)};
    const moves={*neighbors(from) {
      if (from.x===3) ms+=4; // First search slice ends after evaluating the descent.
      const x=from.x+1;
      if (x>9) return;
      yield {from,x,y:x===2?65:64,z:0,hash:String(x),cost:10,medium:'ground',
        motion:x===2?'jump':x===3?'drop':'walk',...(x===1 && firstEdge)};
    }};
    return planner.plan(start,moves,{...goal,upperBound:()=>1,match:p=>{
      const ids=p.x===8?['work']:[];return {ids,count:ids.length};
    }},{prefix});
  }
  for (const kind of ['face','point']) {
    const prefix=await run(kind);assert.equal(prefix.kind,'prefix');
    assert.deepEqual(prefix.path.slice(0,3).map(e=>e.motion),['walk','jump','drop']);
    assert.ok(prefix.path.every(e=>!e.toBreak?.length && !e.toPlace?.length && !e.occupied));
    assert.equal((await run(kind,{},false)).kind,'goal');
  }
  for (const invalid of [{occupied:true},{ice:true},{toBreak:[start]},{toPlace:[start]},{toUse:[start]},
    {medium:'water'},{medium:'climb'},{motion:'drop',y:60},{motion:'jump',y:66}]) {
    assert.equal((await run('face',invalid)).kind,'goal');
  }
});

test('2-label Pareto dominance drops editSignature explosion and preserves budget-rich arrival',()=>{
  const base={y:64,z:0,medium:'ground',remainingBreak:1,remainingBlocks:1,remainingDoors:1};
  const p=(x,reserve,editSignature='door=open',cost=0)=>({...base,x,remainingBreak:reserve,editSignature,cost});
  // Different editSignature histories at the same stance/medium share one stanceBucket key.
  assert.equal(stanceBucket(p(1,0,'door=open',2)),stanceBucket(p(1,1,'door=closed',3)));
  const search=new AStar({start:p(0,1),key:stanceBucket,dominates:routeDominates,*neighbors(from) {
    if (from.x===0) yield* [p(1,0,'door=open',2),p(1,1,'door=open',7),p(1,0,'door=open',12)];
    if (from.x===1 && from.remainingBreak===1) yield p(2,0,'door=open',10);
  }});
  const expanded=[];
  for (;;) {
    const {status,node}=search.next();
    if (status==='exhausted') break;
    if (node) expanded.push(node);
  }
  assert.equal(expanded.filter(n=>n.data.x===1).length,2,'keep only cheapest arrival and budget-preserving arrival');
  const goal=expanded.find(n=>n.data.x===2);
  assert.equal(goal.g,17);assert.equal(searchPath(goal)[0].remainingBreak,1);
  for (const key of ['scaffoldRemaining','remainingTools']) {
    const rich={...base,[key]:new Map([[1,2]])}, short={...base,[key]:new Map([[1,1]])};
    assert.equal(routeDominates(rich,short),true);assert.equal(routeDominates(short,rich),false);
  }

  // Multi-resource buckets are strictly capped at 2 labels via pruneStanceBucket.
  const bucketed=new AStar({start:{x:0,y:64,z:0,medium:'ground',remainingBreak:3,remainingBlocks:3,remainingDoors:2},
    key:stanceBucket,dominates:routeDominates,*neighbors(){}});
  const bKey=stanceBucket({x:5,y:64,z:0,medium:'ground'});
  for (const [g,brk,blk] of [[10,1,2],[20,2,1],[30,3,3],[40,0,3],[15,1,2]]) {
    const offered=bucketed.offer({x:5,y:64,z:0,medium:'ground',remainingBreak:brk,remainingBlocks:blk,remainingDoors:2},g,null);
    if (offered) pruneStanceBucket(bucketed,bKey,offered,2);
    assert.ok((bucketed.buckets.get(bKey)?.size??0)<=2);
  }
  const kept=[...bucketed.buckets.get(bKey)];
  assert.equal(kept.length,2);
  assert.equal(Math.min(...kept.map(l=>l.g)),10);
  assert.equal(Math.max(...kept.map(l=>budgetRank(l.data))),6.5);
});

const timing=()=>({cpuMs:0,maxSliceMs:0,slices:0,expanded:0,searches:0,prefixes:0});

test('continuation search uses the full slice when underwater branches lack an air margin',async()=>{
  let ms=0, offered=0;
  const slices=[], clock=()=>ms;
  const spec=routeSpec({mode:'safe',firstSegmentMs:1,searchTimeoutMs:100});
  const planner=new TripPlanner({spec,timing:timing(),now:clock,guard(){},onSlice:()=>slices.push(offered)});
  planner.clock=clock;
  const moves={airSupply:1,*neighbors(from){
    if (from.x===8) return;
    offered++;
    ms+=from.x===0?3:.75;
    yield {from,x:from.x+1,y:64,z:0,medium:'water',motion:'swim_horiz',cost:340};
  }};
  const goal=navigationGoal(Goals.stand({x:10,y:64,z:0}),{});
  const res=await planner.plan(startMove({x:0,y:64,z:0,medium:'water'},0,0),moves,goal,{prefix:true});
  assert.equal(res.kind,'failure');
  assert.equal(res.reason,'no_stance');
  assert.deepEqual(slices,[1,5,8]);
});
async function landscape({wall=7,bridge=false,tool=true,durability=250,scaffold=2,protectedWall=false,maxPlace=4,mode='wilderness'}={}) {
  const t=new TerrainView({rawBlock:({x,y,z})=>{
    if (x<0 || x>4 || z<0 || z>8 || y<=62 || y>=66) return 'bedrock';
    if (y===63) return bridge && z<wall && (x===2 || x===3)?'air':'bedrock';
    if (y===64 && z<wall && (x===1 || !bridge && x===2)) return 'stone';
    return 'air';
  }}).cached();
  const spec=routeSpec({mode,maxPlace,maxDropDown:0,allowParkour:false,allowWater:false});
  const blockPolicy=new BlockWritePolicy();
  if (protectedWall) blockPolicy.addProtectedRegion({id:'wall',worldProfile:'local',dimension:'overworld',
    min:{x:1,y:64,z:0},max:{x:1,y:64,z:wall-1}});
  const goal=navigationGoal(Goals.stand({x:4,y:64,z:0}),t);
  const pick=t.data.itemsByName.iron_pickaxe, item={name:pick.name,itemId:pick.id,slot:36,remaining:durability};
  const stats=timing();
  const moves=new NavigationMovements({terrain:t,spec,blockPolicy,worldProfile:'local',dimension:'overworld',goal,
    toolBudget:{items:new Map(tool?[[36,item]]:[]),heldSlot:36},hasTool:()=>tool,
    bridgeSupply:scaffold?[{material:'dirt',slot:37,count:scaffold,held:false}]:[],placeConfirmTailMs:100});
  const result=await new TripPlanner({spec,timing:stats,now:()=>performance.now(),guard(){}})
    .plan(startMove({x:0,y:64,z:0},spec.maxBreak,spec.maxPlace),moves,goal);
  return {...result,stats};
}

test('the same millisecond search chooses a short mine or a short detour; missing tool, wear and policy prune edits',async()=>{
  const [short,long,none,wear,protectedWall,safe]=await Promise.all([
    landscape({wall:1,maxPlace:0}),landscape({maxPlace:0}),landscape({tool:false,maxPlace:0}),
    landscape({durability:2,maxPlace:0}),landscape({protectedWall:true,maxPlace:0}),landscape({mode:'safe'}),
  ]);
  for (const route of [short,long,none,wear,protectedWall,safe]) {
    assert.equal(route.kind,'goal',JSON.stringify(route));assert.equal(route.stats.searches,1);
  }
  assert.equal(long.path.flatMap(e=>e.toBreak).length,2);
  for (const alternative of [short,none,wear,protectedWall,safe])
    assert.equal(alternative.path.flatMap(e=>e.toBreak).length,0);
  assert.ok(long.cost<none.cost && long.cost<protectedWall.cost);
});

test('a short dig followed by a short bridge beats a longer complete detour, but inadequate scaffold cannot buy a prefix',async()=>{
  const combined=await landscape({bridge:true});
  const detour=await landscape({bridge:true,scaffold:1});
  assert.equal(combined.kind,'goal',JSON.stringify(combined));
  assert.equal(detour.kind,'goal',JSON.stringify(detour));
  assert.deepEqual(combined.path.filter(e=>e.toBreak.length || e.toPlace.length).map(e=>e.primitive),
    ['ClearAndWalk','BridgeAcross','BridgeAcross']);
  assert.equal(detour.path.flatMap(e=>e.toPlace).length,0);
  assert.ok(combined.cost<detour.cost);
});

test('a search deadline exposes only a certified dry prefix, never the nearer unproved edit',async()=>{
  let ms=0;
  const start={x:0,y:64,z:0,medium:'ground'}, d=p=>5-p.x;
  const spec=routeSpec({mode:'wilderness',searchTimeoutMs:6});
  const planner=new TripPlanner({spec,now:()=>ms,guard(){},timing:timing()});
  planner.clock=()=>ms;
  const goal={kind:'point',selection:'first',lowerBound:d,heuristic:d,upperBound:()=>1,match:()=>({ids:[],count:0})};
  const moves={brakingSafe:e=>e.motion==='walk',*neighbors(from) {
    if (from.x===0) {
      yield {...start,from,x:3,motion:'walk',toBreak:[start],cost:100};
      yield {...start,from,x:1,motion:'walk',cost:100};
    }
    if (from.x===1) { ms+=7;yield {...start,from,x:2,motion:'walk',cost:100}; }
  }};
  const result=await planner.plan(start,moves,goal,{prefix:true});
  assert.equal(result.reason,'search_budget');assert.equal(result.safePrefix,true);
  assert.deepEqual(result.path.map(e=>e.x),[1]);
});

test('dry prefix legs expand up to 32 steps and search_budget never fabricates backward detourFront legs',async()=>{
  let ms=0;
  const start={x:0,y:64,z:0,medium:'ground'};
  const spec=routeSpec({mode:'safe',firstSegmentMs:1,searchTimeoutMs:5});
  const planner=new TripPlanner({spec,now:()=>ms,guard(){},timing:timing()});
  planner.clock=()=>ms;
  const d=p=>Math.abs(40-p.x)+Math.abs(p.z);
  const goal={kind:'point',selection:'first',lowerBound:d,heuristic:d,upperBound:()=>1,match:()=>({ids:[],count:0})};
  const moves={
    brakingSafe:()=>true,
    *neighbors(from) {
      if (from.x<20 && from.z===0) yield {...start,from,x:from.x+1,motion:'walk',cost:100};
      if (from.x===14) { ms+=4; yield null; }
    },
  };
  const prefix=await planner.plan(start,moves,goal,{prefix:true});
  assert.equal(prefix.kind,'prefix');
  assert.equal(prefix.path.length,14); // leave the checked continuation uncommitted
  assert.equal(prefix.dry,true);
  assert.equal(prefix.hasEdits,false);
  assert.equal(prefix.goalReached,false);

  ms=0;
  const planner2=new TripPlanner({spec:routeSpec({mode:'safe',searchTimeoutMs:3}),now:()=>ms,guard(){},timing:timing()});
  planner2.clock=()=>ms;
  const nonImprovingMoves={
    brakingSafe:()=>true,
    *neighbors(from) {
      if (from.x===0 && from.z<3) yield {...start,from,x:0,z:from.z+1,motion:'walk',cost:100};
      if (from.x===0 && from.z===2) { ms+=4; yield null; }
    },
  };
  const failure=await planner2.plan(start,nonImprovingMoves,goal,{prefix:false});
  assert.equal(failure.kind,'failure');
  assert.equal(failure.reason,'search_budget');
  assert.equal(failure.path,undefined);
  assert.equal(failure.goalReached,false);
});

test('a rolling prefix follows the open detour rather than a closer, exhausted branch',async()=>{
  let ms=0;
  const start={x:0,y:64,z:0,medium:'ground'};
  const spec=routeSpec({mode:'safe',firstSegmentMs:3,searchTimeoutMs:30});
  const planner=new TripPlanner({spec,now:()=>ms,guard(){},timing:timing()});
  planner.clock=()=>ms;
  const distance=p=>Math.hypot(5-p.x,p.z);
  const goal={kind:'point',selection:'first',lowerBound:distance,heuristic:distance,upperBound:()=>1,
    match:()=>({ids:[],count:0})};
  const step=(from,x,z,cost)=>({...start,from,x,z,cost,motion:'walk'});
  const moves={brakingSafe:()=>true,*neighbors(from) {
    if (from.z===0 && from.x<3) yield step(from,from.x+1,0,100);
    if (from===start) yield step(from,0,1,500);
    if (from.z===1 && from.x===0) { ms+=4; yield step(from,1,1,100); }
  }};
  const prefix=await planner.plan(start,moves,goal,{prefix:true});
  assert.equal(prefix.kind,'prefix');
  assert.deepEqual(prefix.path.map(e=>[e.x,e.z]),[[0,1]]);
  assert.deepEqual([prefix.progressWitness.to.x,prefix.progressWitness.to.z],[1,1]);

  ms=0;
  const exhausted=await planner.plan(start,{*neighbors(from){
    if (from.x<3) yield step(from,from.x+1,0,100);
  }},goal,{prefix:true});
  assert.equal(exhausted.kind,'failure');
  assert.deepEqual(exhausted.path??[],[],'a closer blind alley is not a reason to walk');

  ms=0;
  const retreatingDetour=await planner.plan(start,{brakingSafe:()=>true,*neighbors(from){
    if (from===start) yield step(from,1,0,100);
    if (from===start) yield step(from,0,-1,120);
    if (from.z===-1) { ms+=4; yield step(from,0,-2,120); }
    if (from.z===-2) yield step(from,1,-2,100);
  }},goal,{prefix:true});
  assert.equal(retreatingDetour.kind,'prefix');
  assert.ok(retreatingDetour.path.every(e=>e.x===0 && e.z<0),'detour initially heads away from goal');
});

test('underground solid-stone staircase and horizontal tunnel solve forward without search_budget or backwards detour',async()=>{
  const world={
    rawBlock(p) {
      const x=Math.floor(p.x), y=Math.floor(p.y), z=Math.floor(p.z);
      if (z===0 && x>=-10 && x<=0) {
        const floorY=60-x;
        if (y>=floorY && y<=floorY+2) return {name:'air',stateId:0,boundingBox:'empty',shapes:[],getProperties:()=>({})};
      }
      return {name:'stone',stateId:1,boundingBox:'block',shapes:[[0,0,0,1,1,1]],getProperties:()=>({})};
    },
  };
  const t=new TerrainView(world);
  const blockPolicy={canEditForNavigation:()=>({allowed:true}),checkUse:()=>({allowed:true})};
  const spec=routeSpec({mode:'wilderness',maxBreak:32,maxPlace:16});
  const start=startMove({x:0,y:60,z:0,medium:'ground'},32,16);

  for (const [label,dest] of [['stair',{x:8,y:52,z:0}],['tunnel',{x:8,y:60,z:0}]]) {
    const goal=navigationGoal(Goals.within(dest,2.5),t);
    const moves=new NavigationMovements({
      terrain:t.cached(),spec,blockPolicy,worldProfile:'local',dimension:'overworld',
      goal,miningCost:()=>300,hasTool:()=>true,scaffold:'cobblestone',scaffoldCount:64,
      bridgeSupply:[{material:'cobblestone',slot:36,count:64,held:false}],
      startPos:start,sprintAvailable:true,
    });
    const t0=performance.now();
    const plan=await new TripPlanner({spec,timing:timing(),now:()=>performance.now(),guard(){}}).plan(start,moves,goal,{prefix:true});
    const elapsedMs=performance.now()-t0;
    assert.ok(['goal','prefix'].includes(plan.kind),`${label} returned ${plan.kind}:${plan.reason}`);
    assert.ok(plan.path?.length>=1 && plan.path[0].x>0,`${label} stepped backwards: ${JSON.stringify(plan.path?.[0])}`);
    assert.equal(plan.hasEdits,true);
    assert.equal(plan.dry,false);
    assert.ok(elapsedMs<1500,`${label} took too long: ${elapsedMs}ms`);
  }
});

test('Goals.reachFace provides positive admissible gradient inside 15x15x15 around target without dead zone',()=>{
  const t=new TerrainView({rawBlock:({x,y,z})=>{
    if (y<=63) return 'stone';
    if (x===10 && y===64 && z===0) return 'iron_ore';
    return 'air';
  }}).cached();
  const target={x:10,y:64,z:0};
  const digGoal=Goals.reachFace([target],'dig',t);
  // Distances 5..7 from target must all have strictly positive decreasing lowerBound (no +3 dead zone).
  let prev=Infinity;
  for (let x=2;x<=5;x++) {
    const h=digGoal.lowerBound({x,y:64,z:0});
    assert.ok(h>0,`expected positive lowerBound at x=${x}, got ${h}`);
    assert.ok(h<prev,`expected strictly decreasing lowerBound at x=${x}: ${h} < ${prev}`);
    prev=h;
  }
  assert.equal(digGoal.lowerBound({x:6,y:64,z:0}),0);
  assert.equal(digGoal.isEnd({x:6,y:64,z:0}),true);

  // Occluded stance stays unreached even when lowerBound is 0.
  const walled=new TerrainView({rawBlock:({x,y,z})=>{
    if (y<=63) return 'stone';
    if (x===10 && y===64 && z===0) return 'iron_ore';
    if (x===9 && (y===64 || y===65) && z===0) return 'stone';
    return 'air';
  }}).cached();
  const occluded=Goals.reachFace([target],'dig',walled);
  assert.equal(occluded.lowerBound({x:7,y:64,z:0}),0);
  assert.equal(occluded.isEnd({x:7,y:64,z:0}),false);

  // Place jump-envelope admissibility above head.
  const placeGoal=Goals.reachFace([{x:10,y:70,z:0}],'place',t);
  assert.equal(placeGoal.lowerBound({x:10,y:64,z:0}),0);
  assert.ok(placeGoal.lowerBound({x:10,y:62,z:0})>0);
});

test('rolling weighted A* crosses the U-wall without committing a speculative edit',async()=>{
  // U-corridor: open at z=0 (x=0..18), divider wall at z=1 (x=1..24), target at (20,64,2) with dirt wall at (18,64,2)
  const t=new TerrainView({rawBlock:({x,y,z})=>{
    if (y<=63) return 'bedrock';
    if (y>=67) return 'bedrock';
    if (x<0 || x>24 || z<0 || z>2) return 'bedrock';
    if (z===0 && x>=19) return 'bedrock';
    if (z===1 && x>=1) return 'bedrock';
    if (x===18 && z===2 && y===64) return 'dirt';
    return 'air';
  }}).cached();
  const blockPolicy={canEditForNavigation:()=>({allowed:true}),checkUse:()=>({allowed:true})};
  const spec=routeSpec({mode:'wilderness',maxBreak:16,maxPlace:8});
  const goal=navigationGoal(Goals.stand({x:20,y:64,z:2}),t);
  const moves=new NavigationMovements({
    terrain:t,spec,blockPolicy,worldProfile:'local',dimension:'overworld',
    goal,miningCost:()=>200,hasTool:()=>true,startPos:{x:18,y:64,z:0},sprintAvailable:true,
  });
  const planner=new TripPlanner({spec,timing:timing(),now:()=>performance.now(),guard(){}});
  const leg1=await planner.plan(startMove({x:18,y:64,z:0,medium:'ground'},16,8),moves,goal,{prefix:true});
  assert.equal(leg1.kind,'prefix');
  assert.equal(leg1.localHorizon,true);
  assert.equal(leg1.goalReached,false);
  assert.equal(leg1.progressWitness.kind,'proven_route');
  assert.ok(leg1.path.every(e=>!e.toBreak.length && !e.toPlace.length));

  // Advance along the U-wall even as straight-line distance increases.
  const mid=leg1.path.at(-1);
  const moves2=new NavigationMovements({
    terrain:t,spec,blockPolicy,worldProfile:'local',dimension:'overworld',
    goal,miningCost:()=>200,hasTool:()=>true,startPos:mid,sprintAvailable:true,
  });
  const leg2=await planner.plan(startMove({x:mid.x,y:mid.y,z:mid.z,medium:'ground'},16,8),moves2,goal,{prefix:true});
  assert.ok(['prefix','goal'].includes(leg2.kind));
  assert.equal(leg2.path[0].from.x,mid.x);
});

test('P2-3 | local adjacent edits block false dominance without restoring whole-route explosion or breaking 2-label cap',()=>{
  const base={y:64,z:0,medium:'ground',remainingBlocks:1,remainingDoors:1};
  const air={name:'air',stateId:0};
  const undug={...base,x:1,remainingBreak:2};
  const dugAdjacent={...base,x:1,remainingBreak:1,changes:new Map([['2,64,0',air]])};
  const dugDistant={...base,x:1,remainingBreak:1,changes:new Map([['10,64,0',air]])};

  assert.equal(localEditSignature(undug),'');
  assert.equal(localEditSignature(dugAdjacent),'1,0,0:0;');
  assert.equal(localEditSignature(dugDistant),'');
  assert.equal(routeDominates(undug,dugAdjacent),false,'un-dug arrival must not dominate open-passage arrival');
  assert.equal(routeDominates(dugAdjacent,undug),false);
  assert.equal(routeDominates(undug,dugDistant),true,'distant edit outside local window stays dominated');

  // Even with only 1 label in bucket, an un-dug arrival does not reject the open-passage arrival at (1,64,0).
  const start={...base,x:0,remainingBreak:2};
  const search=new AStar({start,key:stanceBucket,dominates:routeDominates,*neighbors(from) {
    if (from.x===0) {
      yield {...undug,cost:5};
      yield {...dugAdjacent,cost:12};
      yield {...dugDistant,cost:20};
    }
    if (from.x===1 && from.changes?.get('2,64,0')?.name==='air') {
      yield {...base,x:2,remainingBreak:1,changes:from.changes,cost:4};
    }
  }});
  const expanded=[];
  for (;;) {
    const {status,node}=search.next();
    if (status==='exhausted') break;
    if (node) expanded.push(node);
  }
  assert.equal(expanded.filter(n=>n.data.x===1).length,2);
  const goal=expanded.find(n=>n.data.x===2);
  assert.ok(goal,'open-passage arrival must survive dominance and reach goal');
  assert.equal(goal.g,16);

  // Verify NavigationMovements.edge populates localEditSig on adjacent edits while keeping 2-label bucket cap.
  const t=new TerrainView({rawBlock:({x,y,z})=>{
    if (y<=63) return 'bedrock';
    if (x===2 && y===64 && z===0) return 'stone';
    return 'air';
  }}).cached();
  const mv=new NavigationMovements({terrain:t,spec:routeSpec({mode:'wilderness'}),
    blockPolicy:new BlockWritePolicy(),worldProfile:'local',dimension:'overworld',
    goal:navigationGoal(Goals.stand({x:3,y:64,z:0}),t),hasTool:()=>true});
  const eUndug=mv.edge(startMove({x:0,y:64,z:0},2,2),{x:1,y:64,z:0,medium:'ground'},'walk','walk',230);
  const eDug=mv.edge(startMove({x:0,y:64,z:0},2,2),{x:1,y:64,z:0,medium:'ground'},'dig','walk',400,
    {dig:[{x:2,y:64,z:0}],updates:new Map([['2,64,0',t.describe('air')]])});
  assert.equal(eUndug.localEditSig,'');
  assert.notEqual(eDug.localEditSig,'');
  assert.equal(routeDominates(eUndug,eDug),false);

  // 3rd label still respects pruneStanceBucket(..., 2).
  const bucketed=new AStar({start,key:stanceBucket,dominates:routeDominates,*neighbors(){}});
  const bKey=stanceBucket({x:1,y:64,z:0,medium:'ground'});
  for (const [g,data] of [[5,undug],[12,dugAdjacent],[18,{...base,x:1,remainingBreak:3,changes:new Map([['0,64,1',air]])}]]) {
    const offered=bucketed.offer(data,g,null);
    if (offered) pruneStanceBucket(bucketed,bKey,offered,2);
    assert.ok((bucketed.buckets.get(bKey)?.size??0)<=2);
  }
});

test('P2-4 | Goals.reachFace lowerBound is 0 whenever isEnd is true on oak_fence and partial place supports',()=>{
  const fenceTerrain=new TerrainView({rawBlock:({x,y,z})=>{
    if (x===0 && y===64 && z===0) return 'oak_fence';
    if (x===0 && y===68 && z===0) return 'water';
    return 'air';
  }}).cached();
  const fenceGoal=Goals.reachFace([{x:0,y:64,z:0}],'dig',fenceTerrain);
  const waterStance={x:0,y:68,z:0,medium:'water'};
  assert.equal(fenceGoal.isEnd(waterStance),true);
  assert.equal(fenceGoal.lowerBound(waterStance),0);
  assert.ok(fenceGoal.lowerBound({x:0,y:70,z:0,medium:'water'})>0);

  const slabTerrain=new TerrainView({rawBlock:({x,y,z})=>{
    if (x===0 && y===63 && z===0) return {name:'stone_slab',properties:{type:'bottom',waterlogged:false}};
    if (x===0 && y===65 && z===0) return 'water';
    return 'air';
  }}).cached();
  const slabGoal=Goals.reachFace([{x:0,y:64,z:0}],'place',slabTerrain,{jump:false});
  const aboveWater={x:0,y:65,z:0,medium:'water'};
  assert.equal(slabGoal.isEnd(aboveWater),true);
  assert.equal(slabGoal.lowerBound(aboveWater),0);
  assert.ok(slabGoal.lowerBound({x:0,y:70,z:0,medium:'water'})>0);
});

test('P1-1 | parkour runway under a starting roof still emits parkour edges and reaches the far landing',async()=>{
  const t=new TerrainView({rawBlock:({x,y,z})=>{
    if (x===0 && y===66 && z===0) return 'stone';
    if (y<=63 && (x<=2 || x>=6)) return 'stone';
    return 'air';
  }}).cached();
  const blockPolicy=new BlockWritePolicy();
  const spec=routeSpec('safe');
  const start=startMove({x:0,y:64,z:0,medium:'ground'},spec.maxBreak,spec.maxPlace);
  const goal=navigationGoal(Goals.stand({x:6,y:64,z:0}),t);
  const moves=new NavigationMovements({
    terrain:t,spec,blockPolicy,worldProfile:'local',dimension:'overworld',
    goal,hasTool:()=>true,startPos:start,sprintAvailable:true,
  });
  const startEdges=[...moves.neighbors(start)].filter(Boolean);
  assert.ok(startEdges.some(e=>e.motion==='parkour' && e.x===6 && e.y===64 && e.z===0),
    'expected parkour edge from roofed start across 3-block gap');
  const plan=await new TripPlanner({spec,timing:timing(),now:()=>performance.now(),guard(){}}).plan(start,moves,goal,{prefix:false});
  assert.equal(plan.kind,'goal');
  assert.ok(plan.path.some(e=>e.motion==='parkour'),'expected TripPlanner to reach goal via parkour');
});

test('buried-goal rock heuristic still selects a lower-cost parallel open cave instead of digging straight through stone',async()=>{
  const t=new TerrainView({rawBlock:({x,y,z})=>{
    const open=(y===60||y===61)&&(
      (x===0&&z>=0&&z<=4)||
      (z===0&&x>=1&&x<=3)||
      (z===4&&x>=0&&x<=10)||
      (x===10&&z===3)
    );
    return open?'air':'stone';
  }}).cached();
  const blockPolicy={canEditForNavigation:()=>({allowed:true}),checkUse:()=>({allowed:true})};
  const spec=routeSpec({mode:'wilderness',maxBreak:32,maxPlace:16});
  const start=startMove({x:0,y:60,z:0,medium:'ground'},32,16);
  const goal=navigationGoal(Goals.within({x:10,y:60,z:0},0.5),t);
  let totalQuotes=0, quotesAtGoal=0;
  const moves=new NavigationMovements({
    terrain:t,spec,blockPolicy,worldProfile:'local',dimension:'overworld',
    goal,miningCost:pos=>{
      totalQuotes++;
      if (pos.x===10 && pos.y===60 && pos.z===0) quotesAtGoal++;
      return 300;
    },hasTool:()=>true,startPos:start,sprintAvailable:true,
  });
  const plan=await new TripPlanner({spec,timing:timing(),now:()=>performance.now(),guard(){}}).plan(start,moves,goal,{prefix:false});
  assert.ok(totalQuotes>0 && quotesAtGoal>=1,'expected buried-rock quote to be evaluated at goal');
  assert.equal(plan.kind,'goal');
  assert.equal(plan.path.flatMap(e=>e.toBreak).length,6);
  assert.ok(plan.path.some(e=>e.z===4),'expected detour through parallel open cave at z=4');
});

test('relative cpuEnd keeps full searchTimeoutMs across accumulated session timing.cpuMs',async()=>{
  let ms=0;
  const clock=()=>ms;
  const stats={...timing(),cpuMs:2450};
  const spec=routeSpec({mode:'wilderness',searchTimeoutMs:200});
  const planner=new TripPlanner({spec,timing:stats,now:clock,guard(){}});
  planner.clock=clock;
  const start={x:0,y:64,z:0,medium:'ground',hash:'0'};
  const goal=Goals.within({x:6.5,y:64,z:.5},.6);
  const moves={*neighbors(from) {
    ms+=12;
    if (from.x>=6) return;
    const x=from.x+1;
    yield {from,x,y:64,z:0,hash:String(x),cost:10,medium:'ground',motion:'walk'};
  }};
  const plan=await planner.plan(start,moves,{...goal,upperBound:()=>1,match:p=>({ids:p.x===6?['g']:[],count:p.x===6?1:0})},{prefix:false});
  assert.equal(plan.kind,'goal');
  assert.equal(plan.path.length,6);
  assert.ok(stats.cpuMs>=2520);
});

test('non-combat engage goal allows dry prefixing and exposes full search budget',async()=>{
  let ms=0;
  const clock=()=>ms;
  const stats=timing();
  const spec=routeSpec({mode:'safe',firstSegmentMs:2,searchTimeoutMs:500});
  const planner=new TripPlanner({spec,timing:stats,now:clock,guard(){}});
  planner.clock=clock;
  const target={position:{x:12.5,y:64,z:.5},width:.6,height:1.8,isValid:true};
  const t=new TerrainView({rawBlock:({y})=>y<=63?'bedrock':'air'}).cached();
  const baseGoal=Goals.entityBand(()=>target,t,{min:0,max:2,visible:false,combat:false});
  assert.equal(baseGoal.combat,false);
  const goal=navigationGoal(baseGoal,t);
  assert.equal(goal.combat,false);
  const start={x:0,y:64,z:0,medium:'ground',hash:'0'};
  const moves={*neighbors(from) {
    if (from.x===3) ms+=5;
    if (from.x>=12) return;
    const x=from.x+1;
    yield {from,x,y:64,z:0,hash:String(x),cost:10,medium:'ground',motion:'walk'};
  }};
  const prefix=await planner.plan(start,moves,goal,{prefix:true});
  assert.equal(prefix.kind,'prefix');
  assert.equal(prefix.safePrefix,true);
  assert.ok(prefix.path.length>=3);
});

test('buried-rock heuristic tolerates small pockets near goal and along interior sample line',async()=>{
  const t=new TerrainView({rawBlock:({x,y,z})=>{
    if (y<=58 || y>=64 || x<-1 || x>12 || z<-2 || z>6) return 'bedrock';
    if (y>=60 && y<=62 && z===4 && x>=0 && x<=10) return 'air';
    if (y>=60 && y<=62 && z===0 && x===0) return 'air';
    if (y>=60 && y<=62 && x===0 && z>=0 && z<=4) return 'air';
    if (y>=60 && y<=62 && x===10 && z>=1 && z<=4) return 'air';
    if ((x===10 && y===61 && z===-1) || (x===5 && y===60 && z===0)) return 'air';
    return 'stone';
  }}).cached();
  const spec=routeSpec({mode:'wilderness',maxBreak:32,maxPlace:0,allowParkour:false,allowWater:false,searchTimeoutMs:500});
  const blockPolicy=new BlockWritePolicy();
  const start=startMove({x:0,y:60,z:0,medium:'ground'},32,0);
  const goal=navigationGoal(Goals.within({x:10,y:60,z:0},0.5),t);
  let totalQuotes=0, quotesAtGoal=0;
  const moves=new NavigationMovements({
    terrain:t,spec,blockPolicy,worldProfile:'local',dimension:'overworld',goal,
    miningCost:pos=>{
      totalQuotes++;
      if (pos.x===10 && pos.y===60 && pos.z===0) quotesAtGoal++;
      return 300;
    },hasTool:()=>true,startPos:start,sprintAvailable:true,
  });
  const plan=await new TripPlanner({spec,timing:timing(),now:()=>performance.now(),guard(){}}).plan(start,moves,goal,{prefix:false});
  assert.ok(totalQuotes>0 && quotesAtGoal>=1);
  assert.equal(plan.kind,'goal');
  assert.ok(plan.path.some(e=>e.z===4),'expected detour through open cave despite pockets');
});

test('long dry tail past EDIT_HORIZON is not chopped into localHorizon prefix',async()=>{
  const stats=timing();
  const spec=routeSpec({mode:'wilderness',firstSegmentMs:200,searchTimeoutMs:500});
  const planner=new TripPlanner({spec,timing:stats,now:()=>performance.now(),guard(){}});
  const goal=navigationGoal(Goals.within({x:20.5,y:64,z:.5},.5),{});
  const start={x:0,y:64,z:0,medium:'ground',hash:'0',toBreak:[],toPlace:[],toUse:[]};
  const moves={brakingSafe:()=>true,*neighbors(from) {
    if (from.x>=20) return;
    const x=from.x+1;
    const isEdit=x===2;
    yield {from,x,y:64,z:0,hash:String(x),cost:10,medium:'ground',motion:'walk',
      toBreak:isEdit?[{x:2,y:64,z:0}]:[],toPlace:[],toUse:[]};
  }};
  const plan=await planner.plan(start,moves,goal,{prefix:true});
  assert.equal(plan.kind,'goal');
  assert.equal(stats.searches,1);
});

test('planner commits a breathable water prefix but requires a complete route before editing',async()=>{
  const runPrefix=async({withWater=false,withEdit=false,bridgeEdit=false,exhaustBudget=false}={})=>{
    let ms=0;
    const clock=()=>ms, stats=timing();
    const spec=routeSpec({mode:'wilderness',firstSegmentMs:exhaustBudget?200:2,searchTimeoutMs:exhaustBudget?4:500});
    const planner=new TripPlanner({spec,timing:stats,now:clock,guard(){}});
    planner.clock=clock;
    const goal=navigationGoal(Goals.within({x:10.5,y:64,z:.5},.5),{});
    const start={x:0,y:64,z:0,medium:'ground',hash:'0',toBreak:[],toPlace:[],toUse:[]};
    const moves={brakingSafe:e=>e.motion==='walk' && !e.toBreak?.length,*neighbors(from) {
      if (from.x===2) ms+=5;
      if (from.x>=10) return;
      const x=from.x+1;
      if (withWater && x<=2) {
        yield {from,x,y:64,z:0,hash:String(x),cost:10,medium:'water',motion:'swim_horiz'};
        return;
      }
      if (withEdit && x===1) {
        yield {from,x,y:64,z:0,hash:String(x),cost:10,medium:'ground',motion:'walk',
          bridge:bridgeEdit,toBreak:bridgeEdit?[]:[{x:1,y:64,z:0}],toPlace:bridgeEdit?[{x:1,y:63,z:0}]:[],toUse:[]};
        return;
      }
      yield {from,x,y:64,z:0,hash:String(x),cost:10,medium:'ground',motion:'walk'};
    }};
    return planner.plan(start,moves,goal,{prefix:true});
  };
  const waterPlan=await runPrefix({withWater:true});
  assert.equal(waterPlan.kind,'prefix');
  assert.equal(waterPlan.safePrefix,false);
  assert.ok(waterPlan.path.some(e=>e.medium==='water'));

  const editPlan=await runPrefix({withEdit:true});
  assert.equal(editPlan.kind,'goal');
  assert.equal(editPlan.path[0].toBreak.length,1);

  const bridgePlan=await runPrefix({withEdit:true,bridgeEdit:true});
  assert.equal(bridgePlan.kind,'goal');

  const budgetFail=await runPrefix({withEdit:true,exhaustBudget:true});
  assert.equal(budgetFail.kind,'failure');
  assert.equal(budgetFail.reason,'search_budget');
  assert.ok(!budgetFail.path?.some(e=>e.toBreak?.length));
});

test('Goals.pickup allows unobstructed clamped edge stance within pickup box while rejecting blocked edges',()=>{
  const t=new TerrainView({rawBlock:({y})=>y<=63?'bedrock':'air'}).cached();
  const item={position:{x:1.95,y:64,z:.5},isValid:true};
  const goal=Goals.pickup(()=>item);
  assert.equal(goal.isEnd({x:0,y:64,z:0},t),true);
  assert.equal(goal.lowerBound({x:0,y:64,z:0}),0);
  const obstructed=new TerrainView({rawBlock:({x,y,z})=>{
    if (y<=63) return 'bedrock';
    if (x===0 && y===64 && z===0) return {name:'oak_trapdoor',properties:{facing:'west',open:true,half:'bottom'}};
    return 'air';
  }}).cached();
  assert.equal(goal.isEnd({x:0,y:64,z:0},obstructed),false);
  const farItem={position:{x:2.2,y:64,z:.5},isValid:true};
  assert.equal(Goals.pickup(()=>farItem).isEnd({x:0,y:64,z:0},t),false);

  // Fragile < 0.08m boundary overlap should bias isEnd toward stepping closer
  const fragileItem={position:{x:2.08,y:64,z:.5},isValid:true};
  assert.equal(Goals.pickup(()=>fragileItem).isEnd({x:0,y:64,z:0},t),false);
  assert.equal(Goals.pickup(()=>fragileItem).isEnd({x:1,y:64,z:0},t),true);
});

test('repro 4b | Goals.within with 0 < radius < 0.75 enforces atPose consistency instead of whole-cell match',()=>{
  const t=new TerrainView({rawBlock:({x,y,z})=>{
    if (y<=63) return 'bedrock';
    if (x===3 && (y===64 || y===65) && z===0) return 'bedrock';
    return 'air';
  }}).cached();
  // Vertical gap 0.5 > radius 0.25: no standing pose in (2,64,0) can satisfy atPose
  assert.equal(Goals.within({x:2.5,y:64.5,z:.5},.25).isEnd({x:2,y:64,z:0},t),false);
  // Wall-occluded 0.1m target near x=3: body width 0.6 cannot reach within 0.1 of 2.95
  assert.equal(Goals.within({x:2.95,y:64,z:.5},.1).isEnd({x:2,y:64,z:0},t),false);
  // Open reachable fractional point within radius 0.25 remains true
  assert.equal(Goals.within({x:2.1,y:64,z:.5},.25).isEnd({x:2,y:64,z:0},t),true);
});

test('repro 5b | a rolling segment never attaches across an obstacle wall',async()=>{
  const t=new TerrainView({rawBlock:({x,y,z})=>{
    if (y<=63 || y>=67) return 'bedrock';
    if (x<0 || x>24 || z<0 || z>2) return 'bedrock';
    if (z===0 && x>=19) return 'bedrock';
    if (z===1 && x>=1) return 'bedrock';
    if (x===18 && z===2 && y===64) return 'dirt';
    return 'air';
  }}).cached();
  const blockPolicy={canEditForNavigation:()=>({allowed:true}),checkUse:()=>({allowed:true})};
  const spec=routeSpec({mode:'wilderness',maxBreak:16,maxPlace:8});
  const goal=navigationGoal(Goals.stand({x:20,y:64,z:2}),t);
  const moves=new NavigationMovements({
    terrain:t,spec,blockPolicy,worldProfile:'local',dimension:'overworld',
    goal,miningCost:()=>200,hasTool:()=>true,startPos:{x:18,y:64,z:0},sprintAvailable:true,
  });
  const planner=new TripPlanner({spec,timing:timing(),now:()=>performance.now(),guard(){}});
  const leg1=await planner.plan(startMove({x:18,y:64,z:0,medium:'ground'},16,8),moves,goal,{prefix:true});
  assert.equal(leg1.kind,'prefix');
  // Query from (17,64,0) on the z=0 side; (17,64,2) is 2.0 blocks away across the z=1 bedrock wall!
  // Force a slice before the complete detour is discovered.
  let ms=0;
  const slicePlanner=new TripPlanner({spec:routeSpec({mode:'wilderness',maxBreak:16,maxPlace:8,firstSegmentMs:2,searchTimeoutMs:50}),
    timing:timing(),now:()=>ms,guard(){}});
  slicePlanner.clock=()=>ms;
  const slowMoves=new NavigationMovements({
    terrain:t,spec,blockPolicy,worldProfile:'local',dimension:'overworld',
    goal,miningCost:()=>200,hasTool:()=>true,startPos:{x:17,y:64,z:0},sprintAvailable:true,
  });
  const origNeighbors=slowMoves.neighbors.bind(slowMoves);
  slowMoves.neighbors=function*(from){ ms+=1; yield* origNeighbors(from); };
  const leg2=await slicePlanner.plan(startMove({x:17,y:64,z:0,medium:'ground'},16,8),slowMoves,goal,{prefix:true});
  assert.equal(leg2.kind,'prefix');
  assert.ok(leg2.path.every(e=>e.z===e.from.z || e.x===0 && e.from.x===0),
    'the only cross-corridor edges must use the entrance at x=0');
});

test('W3-N RED/GREEN | unified goal interface, reachFace wantHigher bounds, editExcluded non-pollution, and retreatFrom LOS cover',async()=>{
  const t=new TerrainView({rawBlock:({x,y,z})=>{
    if (y<=63) return 'bedrock';
    if (x===10 && y===64 && z===0) return 'chest';
    if (x===10 && y===70 && z===0) return 'iron_ore';
    if (x===5 && (z===1 || z===2) && (y===64 || y===65)) return 'stone';
    return 'air';
  }}).cached();
  const blockPolicy=new BlockWritePolicy();
  const threat={position:{x:0.5,y:64,z:0.5},eyeHeight:1.62};
  const item={position:{x:4.5,y:64,z:0.5},isValid:true};
  const mob={position:{x:4.5,y:64,z:0.5},width:.6,height:1.8,isValid:true};

  const allGoals=[
    Goals.stand({x:3,y:64,z:0}),
    Goals.within({x:3.5,y:64,z:0.5},1.5),
    Goals.reachFace([{x:10,y:64,z:0}],'use',t,{reach:3}),
    Goals.pickup(()=>item),
    Goals.entityBand(()=>mob,t,{min:1,max:3}),
    Goals.retreatFrom(()=>threat,7,{rangedOrigins:[threat],terrain:t}),
    Goals.withLeash(Goals.within({x:3.5,y:64,z:0.5},1.5),{pos:{x:0,y:64,z:0},radius:12}),
    navigationGoal(new GoalSet({kind:'point',targets:[{id:'a',ref:{x:3,y:64,z:0}}]}),t),
  ];
  for (const g of allGoals) {
    assert.equal(typeof g.lowerBound,'function',`${g.kind} must expose lowerBound`);
    assert.equal(typeof g.anchors,'function',`${g.kind} must expose anchors`);
    assert.equal(typeof g.matches,'function',`${g.kind} must expose matches`);
    assert.equal(typeof g.editExcluded,'function',`${g.kind} must expose editExcluded`);
  }

  // reachFace at y=64 on flat ground must NOT trigger PillarUp or pollute zone_denied
  const nearChest=Goals.reachFace([{x:10,y:64,z:0}],'use',t,{reach:3});
  assert.equal(nearChest.editExcluded({x:10,y:64,z:0}),true);
  const chestMoves=new NavigationMovements({
    terrain:t,spec:routeSpec({mode:'wilderness',maxBreak:8,maxPlace:8}),blockPolicy,worldProfile:'local',dimension:'overworld',
    goal:nearChest,bridgeSupply:[{material:'cobblestone',slot:36,count:8,held:true}],scaffold:'cobblestone',scaffoldCount:8,
  });
  const flatNeighbors=[...chestMoves.neighbors(startMove({x:4,y:64,z:0,medium:'ground'},8,8))].filter(Boolean);
  assert.equal(flatNeighbors.some(e=>e.primitive==='PillarUp' || e.primitive==='DigAndPillar'),false,
    'near target at same Y on flat ground must not emit PillarUp');
  // Trying to step adjacent to target chest must skip edit edges without blaming zone_denied
  [...chestMoves.neighbors(startMove({x:9,y:64,z:0,medium:'ground'},8,8))];
  assert.equal(chestMoves.denials.has('zone_denied'),false,'goal.editExcluded must not pollute denials with zone_denied');

  // High reachFace target at y=70 STILL allows PillarUp when higher Y is required
  const highOre=Goals.reachFace([{x:10,y:70,z:0}],'dig',t);
  const highMoves=new NavigationMovements({
    terrain:t,spec:routeSpec({mode:'wilderness',maxBreak:8,maxPlace:8}),blockPolicy,worldProfile:'local',dimension:'overworld',
    goal:highOre,bridgeSupply:[{material:'cobblestone',slot:36,count:8,held:true}],scaffold:'cobblestone',scaffoldCount:8,
  });
  const highNeighbors=[...highMoves.neighbors(startMove({x:9,y:64,z:0,medium:'ground'},8,8))].filter(Boolean);
  assert.equal(highNeighbors.some(e=>e.primitive==='PillarUp'),true,'high reachFace target must still allow PillarUp');

  // retreatFrom with rangedOrigins prefers occluded cover cell behind stone wall at z=1..2 over exposed (8,64,0)
  const retreatGoal=navigationGoal(Goals.retreatFrom(()=>threat,7,{rangedOrigins:[threat],terrain:t}),t);
  const rMoves=new NavigationMovements({
    terrain:t,spec:routeSpec({mode:'safe'}),blockPolicy,worldProfile:'local',dimension:'overworld',
    goal:retreatGoal,startPos:{x:4,y:64,z:0},sprintAvailable:true,
  });
  const rPlan=await new TripPlanner({spec:routeSpec({mode:'safe'}),timing:timing(),now:()=>performance.now(),guard(){}})
    .plan(startMove({x:4,y:64,z:0,medium:'ground'},0,0),rMoves,retreatGoal,{prefix:false});
  assert.equal(rPlan.kind,'goal');
  const endPos=rPlan.path.at(-1);
  assert.ok(!t.clearRay({x:0.5,y:65.62,z:0.5},{x:endPos.x+.5,y:endPos.y+1.62,z:endPos.z+.5}),
    `expected occluded retreat stance behind wall, got (${endPos.x},${endPos.y},${endPos.z})`);
});

test('W3-N RED/GREEN | quoteDig underwater dig admission, noEditFront water prefix on search_budget, detour_exit, pickup prefix & budget subCauses',async()=>{
  // 1. quoteDig approves underwater dig with water above when oxygen margin is positive, rejects when insufficient_air
  const uwTerrain=new TerrainView({rawBlock:({x,y,z})=>{
    if (y<=62) return 'bedrock';
    if (y>=67) return 'air';
    if (x===1 && y===63 && z===0) return 'stone';
    if (x===1 && y===64 && z===0) return 'dirt';
    return 'water';
  }}).cached();
  const blockPolicy=new BlockWritePolicy();
  const okMoves=new NavigationMovements({
    terrain:uwTerrain,spec:routeSpec({mode:'wilderness',maxBreak:4,allowWater:true}),blockPolicy,worldProfile:'local',dimension:'overworld',
    goal:navigationGoal(Goals.stand({x:2,y:64,z:0}),uwTerrain),hasTool:()=>true,miningCost:()=>200,oxygenLevel:20,
  });
  const okDig=[...okMoves.neighbors(startMove({x:0,y:64,z:0,medium:'water'},4,0))].find(e=>e?.x===1 && e.y===64);
  assert.ok(okDig && okDig.toBreak?.length===1,'underwater dig with water above must be admitted when air margin is positive');

  const lowAirMoves=new NavigationMovements({
    terrain:uwTerrain,spec:routeSpec({mode:'wilderness',maxBreak:4,allowWater:true}),blockPolicy,worldProfile:'local',dimension:'overworld',
    goal:navigationGoal(Goals.stand({x:2,y:64,z:0}),uwTerrain),hasTool:()=>true,miningCost:()=>200,oxygenLevel:1,
  });
  const lowAirDig=[...lowAirMoves.neighbors(startMove({x:0,y:64,z:0,medium:'water'},4,0))].find(e=>e?.x===1 && e.y===64);
  assert.equal(lowAirDig,undefined,'underwater dig with insufficient air must be rejected');

  // 2. Water prefix (noEditFront) is preserved on search_budget with water_oxygen witness & accurate subCause
  let ms=0;
  const clock=()=>ms;
  const waterSpec=routeSpec({mode:'safe',firstSegmentMs:200,searchTimeoutMs:5});
  const waterPlanner=new TripPlanner({spec:waterSpec,timing:timing(),now:clock,guard(){}});
  waterPlanner.clock=clock;
  const waterGoal=navigationGoal(Goals.within({x:10.5,y:64,z:.5},.5),uwTerrain);
  const waterMoves={brakingSafe:()=>false,oxygenLevel:20,*neighbors(from){
    if (from.x===2) ms+=6;
    if (from.x<10) yield {from,x:from.x+1,y:64,z:0,hash:String(from.x+1),cost:340,medium:'water',motion:'swim_horiz'};
  }};
  const waterBudget=await waterPlanner.plan(startMove({x:0,y:64,z:0,medium:'water'},0,0),waterMoves,waterGoal,{prefix:true});
  assert.equal(waterBudget.reason,'search_budget');
  assert.equal(waterBudget.subCause,'plan_wall');
  assert.ok(waterBudget.offered>0 && waterBudget.admitted>0 && waterBudget.expanded>0);
  assert.ok(waterBudget.path?.length>=2,'must retain valid water noEditFront prefix on search_budget');
  assert.equal(waterBudget.leg?.progressWitness?.kind,'water_oxygen');

  // 3. pickup goal supports prefixTrackable
  ms=0;
  const pickupPlanner=new TripPlanner({spec:routeSpec({mode:'safe',firstSegmentMs:2,searchTimeoutMs:500}),timing:timing(),now:clock,guard(){}});
  pickupPlanner.clock=clock;
  const pGoal=navigationGoal(Goals.pickup(()=>({position:{x:12.5,y:64,z:.5},isValid:true})),{});
  const pMoves={brakingSafe:()=>true,*neighbors(from){
    if (from.x===3) ms+=4;
    if (from.x<12) yield {from,x:from.x+1,y:64,z:0,hash:String(from.x+1),cost:235,medium:'ground',motion:'walk'};
  }};
  const pPlan=await pickupPlanner.plan(startMove({x:0,y:64,z:0,medium:'ground'},0,0),pMoves,pGoal,{prefix:true});
  assert.equal(pPlan.kind,'prefix','pickup goal must support prefixTrackable');
  assert.ok(pPlan.leg && pPlan.leg.edges.length>=1);

  // 4. Obstacle detour exit around wall admits non-monotone detour_exit Leg on sliceReady
  const wallT=new TerrainView({rawBlock:({x,y,z})=>{
    if (y<=63 || y>=67) return 'bedrock';
    if (x===3 && z>=0 && z<=2) return 'bedrock';
    if (z===3 && x>=1 && x<=3) return 'bedrock';
    return 'air';
  }}).cached();
  ms=0;
  const dPlanner=new TripPlanner({spec:routeSpec({mode:'safe',firstSegmentMs:2,searchTimeoutMs:50}),timing:timing(),now:clock,guard(){}});
  dPlanner.clock=clock;
  const dGoal=navigationGoal(Goals.stand({x:5,y:64,z:0}),wallT);
  const dMoves=new NavigationMovements({terrain:wallT,spec:routeSpec({mode:'safe'}),blockPolicy,worldProfile:'local',dimension:'overworld',goal:dGoal});
  const origDNeighbors=dMoves.neighbors.bind(dMoves);
  let expansions=0;
  dMoves.neighbors=function*(from){
    expansions++;
    if (expansions>=14) ms+=3;
    yield* origDNeighbors(from);
  };
  const dPlan=await dPlanner.plan(startMove({x:2,y:64,z:0,medium:'ground'},0,0),dMoves,dGoal,{prefix:true});
  assert.ok(['prefix','goal'].includes(dPlan.kind),`expected detour prefix or goal, got ${dPlan.kind}:${dPlan.reason}`);
  assert.ok(dPlan.leg?.progressWitness,'expected progressWitness on detour Leg');

  // 5. search_budget subCauses: plan_work and label_limit
  const workStats=timing();
  const workPlanner=new TripPlanner({spec:routeSpec({mode:'safe',searchTimeoutMs:3}),timing:workStats,now:()=>0,guard(){}});
  let fakeCpu=0;
  workPlanner.clock=()=>{ fakeCpu+=2; return fakeCpu; };
  const workRes=await workPlanner.plan(startMove({x:0,y:64,z:0,medium:'ground'},0,0),{brakingSafe:()=>true,*neighbors(from){
    yield {from,x:from.x+1,y:64,z:0,hash:String(from.x+1),cost:100,medium:'ground',motion:'walk'};
  }},navigationGoal(Goals.stand({x:1000,y:64,z:0}),{}),{prefix:false});
  assert.equal(workRes.reason,'search_budget');
  assert.equal(workRes.subCause,'plan_work');

  const lblPlanner=new TripPlanner({spec:routeSpec({mode:'safe',searchTimeoutMs:5000}),timing:timing(),now:()=>0,guard(){}});
  lblPlanner.clock=()=>0;
  const lblRes=await lblPlanner.plan(startMove({x:0,y:64,z:0,medium:'ground'},0,0),{brakingSafe:()=>true,*neighbors(from){
    for (const [dx,dz] of [[1,0],[0,1],[0,-1],[-1,0]]) {
      const nx=from.x+dx, nz=from.z+dz;
      yield {from,x:nx,y:64,z:nz,hash:`${nx},${nz}`,cost:100,medium:'ground',motion:'walk'};
    }
  }},navigationGoal(Goals.stand({x:30000,y:64,z:0}),{}),{prefix:false});
  assert.equal(lblRes.reason,'search_budget');
  assert.equal(lblRes.subCause,'label_limit');
});

test('unified wilderness search keeps the cheap complete route and maximizes coverage', async () => {
  // 1. Cheap pass finds complete south path (cost > nearDirect threshold); edit pass explores east blind prefix hitting sliceReady.
  let ms = 0;
  const clock = () => ms;
  const spec = routeSpec({ mode: 'wilderness', maxBreak: 2, maxPlace: 0, firstSegmentMs: 50, searchTimeoutMs: 400 });
  const planner = new TripPlanner({ spec, timing: { cpuMs: 0, maxSliceMs: 0, slices: 0, expanded: 0, searches: 0, prefixes: 0 }, now: clock, guard() {} });
  planner.clock = clock;
  const goal = navigationGoal(Goals.stand({ x: 5, y: 64, z: 0 }), {});
  const southChain = [
    { x: 0, y: 64, z: 1 },
    { x: 0, y: 64, z: 2 },
    { x: 1, y: 64, z: 2 },
    { x: 2, y: 64, z: 2 },
    { x: 3, y: 64, z: 2 },
    { x: 4, y: 64, z: 2 },
    { x: 5, y: 64, z: 2 },
    { x: 5, y: 64, z: 1 },
    { x: 5, y: 64, z: 0 },
  ];
  const southMoves = {
    brakingSafe: () => true,
    *neighbors(from) {
      if (!this.noEdits && from.z === 0 && from.x >= 0 && from.x < 3) {
        if (from.x === 2) ms += 60;
        yield {
          from, x: from.x + 1, y: 64, z: 0, hash: `e:${from.x + 1}`,
          cost: 120, medium: 'ground', motion: 'walk',
          ...(from.x === 0 ? { toBreak: [{ x: 1, y: 64, z: 0 }], broken: 1 } : {}),
        };
      }
      const idx = from.z === 0 && from.x === 0 ? -1 : southChain.findIndex((p) => p.x === from.x && p.z === from.z);
      const next = southChain[idx + 1];
      if (next && !(from.x === 5 && from.z === 0)) {
        yield { from, x: next.x, y: 64, z: next.z, hash: `s:${next.x},${next.z}`, cost: 350, medium: 'ground', motion: 'walk' };
      }
    },
  };
  const coveRes = await planner.plan(startMove({ x: 0, y: 64, z: 0, medium: 'ground' }, 2, 0), southMoves, goal, { prefix: true });
  assert.equal(coveRes.kind, 'goal', `Expected complete cheap south route instead of blind east prefix, got ${JSON.stringify(coveRes)}`);
  assert.deepEqual({ x: coveRes.path[0].x, y: coveRes.path[0].y, z: coveRes.path[0].z }, { x: 0, y: 64, z: 1 });

  // 2. max_coverage goal: 1-of-2 cheap vs 2-of-2 edit outcome prefers 2-of-2; timeout downgrades exactness on 1-of-2 incumbent.
  ms = 0;
  const covGoal = navigationGoal({
    kind: 'face',
    selection: 'max_coverage',
    maxCoverage: 2,
    lowerBound: () => 0,
    heuristic: () => 0,
    anchors: () => [],
    upperBound: () => 2,
    isEnd: (p) => p.x === 1 || p.x === -1,
    coverage: (p) => (p.x === -1 ? 2 : p.x === 1 ? 1 : 0),
    goalIds: (p) => (p.x === -1 ? ['a', 'b'] : p.x === 1 ? ['a'] : []),
  }, {});
  const covMoves = {
    brakingSafe: () => true,
    *neighbors(from) {
      if (from.x === 0 && from.z === 0) {
        yield { from, x: 1, y: 64, z: 0, hash: '1,0', cost: 100, medium: 'ground', motion: 'walk' };
        if (!this.noEdits) {
          yield { from, x: -1, y: 64, z: 0, hash: '-1,0', cost: 400, medium: 'ground', motion: 'walk', toBreak: [{ x: -1, y: 64, z: 0 }], broken: 1 };
        }
      }
    },
  };
  const covPlanner = new TripPlanner({ spec: routeSpec({ mode: 'wilderness', maxBreak: 2, firstSegmentMs: 50, searchTimeoutMs: 400 }), timing: { cpuMs: 0, maxSliceMs: 0, slices: 0, expanded: 0, searches: 0, prefixes: 0 }, now: () => ms, guard() {} });
  covPlanner.clock = () => ms;
  const covRes = await covPlanner.plan(startMove({ x: 0, y: 64, z: 0, medium: 'ground' }, 2, 0), covMoves, covGoal, { prefix: false });
  assert.equal(covRes.kind, 'goal');
  assert.equal(covRes.match?.count, 2, `Must return 2-of-2 coverage instead of 1-of-2 cheap route: ${JSON.stringify(covRes)}`);
  assert.equal(covRes.exact, true);

  let budgetMs = 0;
  const budgetMoves = {
    brakingSafe: () => true,
    *neighbors(from) {
      if (from.x === 0 && from.z === 0) {
        yield { from, x: 1, y: 64, z: 0, hash: '1,0', cost: 100, medium: 'ground', motion: 'walk' };
        if (!this.noEdits) {
          yield { from, x: 2, y: 64, z: 0, hash: '2,0', cost: 150, medium: 'ground', motion: 'walk', toBreak: [{ x: 2, y: 64, z: 0 }], broken: 1 };
        }
      } else if (!this.noEdits && from.x === 2) {
        budgetMs += 500;
        yield { from, x: -1, y: 64, z: 0, hash: '-1,0', cost: 250, medium: 'ground', motion: 'walk' };
      }
    },
  };
  const budgetPlanner = new TripPlanner({ spec: routeSpec({ mode: 'wilderness', maxBreak: 2, firstSegmentMs: 50, searchTimeoutMs: 400 }), timing: { cpuMs: 0, maxSliceMs: 0, slices: 0, expanded: 0, searches: 0, prefixes: 0 }, now: () => budgetMs, guard() {} });
  budgetPlanner.clock = () => budgetMs;
  const budgetRes = await budgetPlanner.plan(startMove({ x: 0, y: 64, z: 0, medium: 'ground' }, 2, 0), budgetMoves, covGoal, { prefix: false });
  assert.equal(budgetRes.kind, 'goal');
  assert.equal(budgetRes.match?.count, 1);
  assert.equal(budgetRes.exact, false, 'Fallback to 1-of-2 incumbent after edit pass search_budget must mark exact:false');
});

test('interrupted navigation cannot resurrect a section invalidated by a server block', async () => {
  const flatT = new TerrainView({
    rawBlock: ({ x, y, z }) => (x < -2 || x > 20 || z < -2 || z > 2 ? null : y <= 63 ? 'stone' : 'air'),
  }).cached();
  const body = Object.assign(new EventEmitter(), { epoch: 1 });
  const entity = { position: { x: 0.5, y: 64, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, height: 1.8, width: 0.6, eyeHeight: 1.62, onGround: true, effects: {} };
  const bot = Object.assign(new EventEmitter(), {
    entity, entities: {}, version: '1.20.1', inventory: { slots: [] },
    setControlState() {}, clearControlStates() {}, lookAt() {},
  });
  let ms = 0;
  const memory = new TripMemory({ epoch: 1, dimension: 'overworld', now: () => ms });
  const engine = new NavigationEngine({
    bot, body, memory, terrain: flatT, blockPolicy: new BlockWritePolicy(),
    worldProfile: 'local', dimension: () => 'overworld', now: () => ms,
    rawBlock: (p) => flatT.at(p), sendDig: async () => {}, verifier: new PlacementVerifier(body),
    sleep: async (d) => { ms += d; },
  });
  const a={x:0,y:64,z:0,medium:'ground'}, b={...a,x:1};
  const ac = new AbortController();
  let sawStart = false;
  const runPromise = engine.run(Goals.stand({ x: 16, y: 64, z: 0 }), routeSpec('safe'), {
    epoch: 1,
    signal: ac.signal,
    onSearch: (ev) => {
      if (ev.status === 'started' && !sawStart) {
        sawStart = true;
        memory.regions.observe(a,b);
        body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: { x: 8, y: 64, z: 0 }, state: 'stone', stateId: 1 });
        assert.equal(memory.regions.node(a),null);
        ac.abort();
      }
    },
  });
  const interruptedRes = await runPromise;
  assert.equal(interruptedRes.reached, false);
  assert.equal(memory.regions.node(a),null);
});

test('a distant rock target starts a bounded cut leg without buying its full route',async()=>{
  const start={x:0,y:60,z:0,medium:'ground'};
  const t=new TerrainView({rawBlock:({x,y,z})=>x===0 && z===0 && [60,61].includes(y)?'air':'stone'}).cached();
  const spec=routeSpec({mode:'wilderness',maxBreak:32,maxPlace:0,firstSegmentMs:15});
  const goal=navigationGoal(Goals.stand({x:114,y:60,z:0}),t);
  const moves=new NavigationMovements({terrain:t,spec,goal,miningCost:()=>300,hasTool:()=>true,
    blockPolicy:{canEditForNavigation:()=>({allowed:true}),checkUse:()=>({allowed:true})}});
  const stats=timing();
  const leg=await new TripPlanner({spec,timing:stats,now:()=>performance.now(),guard(){}})
    .plan(startMove(start,32,0),moves,goal,{prefix:true});
  assert.equal(leg.kind,'prefix',JSON.stringify({kind:leg.kind,reason:leg.reason,stats}));
  assert.equal(leg.progressWitness.kind,'witnessed_cut');
  assert.ok(leg.edits.broken>0 && leg.edits.broken<=6);
  assert.equal(leg.edits.placed,0);
  assert.ok(leg.prefixEnd.x>0 && leg.progressWitness.to.x>leg.prefixEnd.x);
  assert.ok(leg.path.filter(e=>e.toBreak.length).every(e=>e.cutWitness && e.expected.size===e.toBreak.length));
});

test('a tried exit blocks its reverse, not the next tread of a vertical switchback',async()=>{
  const [a,b,c,d]=[[0,64],[1,63],[0,62],[1,61]].map(([x,y])=>({x,y,z:0,medium:'ground'}));
  const edge=(from,to)=>({...to,from,motion:to.y>from.y?'jump':'drop',cost:100});
  const bounds=[-1,62,-1,2,67,1], tried=new JourneyExits(()=>false);
  tried.remember(a,b,'depth',0,bounds);
  assert.equal(tried.has(b,a,'depth'),true);
  assert.equal(tried.has(b,c,'depth'),false);
  let ms=0;
  const spec=routeSpec({mode:'safe',firstSegmentMs:1,searchTimeoutMs:100});
  const planner=new TripPlanner({spec,timing:timing(),now:()=>ms,guard(){}});
  planner.clock=()=>ms;
  const goal={kind:'level',selection:'first',lowerBound:()=>0,upperBound:()=>1,match:()=>({ids:[],count:0})};
  const moves={brakingSafe:()=>true,*neighbors(from){
    if (from.y===b.y) { yield edge(from,a);yield edge(from,c); }
    if (from.y===a.y) { ms+=2;yield edge(from,{...a,x:-1,y:63}); }
    if (from.y===c.y) { ms+=2;yield edge(from,d); }
  }};
  const result=await planner.plan(b,moves,goal,{prefix:true,triedExit:(from,to)=>tried.has(from,to,'depth')});
  assert.equal(result.kind,'prefix');
  assert.deepEqual(result.prefixEnd,{x:c.x,y:c.y,z:c.z});
  assert.equal(result.progressWitness.to.y,d.y);
  tried.edited({x:20,y:64,z:0});
  assert.equal(tried.has(b,a,'depth'),true,'an unrelated confirmed edit does not reopen the exit');
  tried.edited({x:0,y:63,z:0});
  assert.equal(tried.has(b,a,'depth'),false);
});

test('a confirmed change at a chunk seam removes stale portal guidance',()=>{
  const regions=new RegionGraph();
  const from={x:15,y:63,z:15,medium:'ground'}, to={x:16,y:64,z:15,medium:'ground'};
  regions.observe(from,to);
  assert.deepEqual(regions.hint(from,to,()=>0,1),{from,to,kind:'ramp'});
  regions.invalidate({x:16,y:63,z:16});
  assert.equal(regions.hint(from,to,()=>0,1),null);
});

test('journey goals separate cave and exterior stances and never accept unknown sky',()=>{
  const cave={x:0,y:49,z:0}, roof={x:0,y:53,z:0};
  const world=blocked=>new TerrainView({rawBlock:({x,y})=>y===48 || x===0 && y===52?'stone':
    blocked && x===0 && y===90?null:'air'});
  const clear=world(false);
  assert.equal(Goals.surface().isEnd(cave,clear),false);
  assert.equal(Goals.surface().isEnd(roof,clear),true,'the verified surface can be lower than the default elevation');
  assert.equal(Goals.surface({minY:56}).isEnd(roof,clear),false);
  assert.equal(Goals.surface().isEnd(roof,world(true)),false);
  assert.equal(Goals.level({y:49,near:{x:.5,z:.5},range:.1}).isEnd(cave,clear),true);
  assert.equal(Goals.level({y:49}).isEnd(roof,clear),false);
  assert.equal(Goals.overland({x:.5,z:.5}).isEnd(cave,clear),false);
  assert.equal(Goals.overland({x:.5,z:.5}).isEnd(roof,clear),true);
  assert.equal(Goals.overland({x:.5,y:49,z:.5}).isEnd(roof,clear),false);
});

test('an overland plan stops on the loaded side of a frontier',async()=>{
  const t=new TerrainView({rawBlock:({x,y,z})=>x>=4?null:
    x<0 || z!==0 && y<70 || y<64?'bedrock':'air'}).cached();
  const spec=routeSpec({mode:'safe',allowParkour:false});
  const goal=navigationGoal(Goals.overland({x:18.5,z:.5,range:.2}),t);
  const moves=new NavigationMovements({terrain:t,spec,goal});
  const plan=await new TripPlanner({spec,timing:timing(),guard(){},now:()=>performance.now()})
    .plan(startMove({x:0,y:64,z:0,medium:'ground'},0,0),moves,goal,{prefix:true});
  assert.equal(plan.kind,'failure');
  assert.equal(plan.reason,'unloaded');
  assert.equal(plan.progressWitness.kind,'load_boundary');
  assert.deepEqual(plan.path.map(e=>e.x),[1,2,3]);
  assert.equal(plan.edits.broken+plan.edits.placed,0);
});

test('stock alone does not authorize a pillar with no landing exit',async()=>{
  const t=new TerrainView({rawBlock:({x,y,z})=>x===0 && z===0 && y>=64?'air':'bedrock'}).cached();
  const spec=routeSpec({mode:'wilderness',maxBreak:0,maxPlace:8,allowBridge:false});
  const goal=navigationGoal(Goals.stand({x:0,y:68,z:0}),t);
  const moves=new NavigationMovements({terrain:t,spec,goal,scaffold:'cobblestone',scaffoldCount:8,
    blockPolicy:{canEditForNavigation:()=>({allowed:true}),checkUse:()=>({allowed:true})}});
  const plan=await new TripPlanner({spec,timing:timing(),guard(){},now:()=>performance.now()})
    .plan(startMove({x:0,y:64,z:0,medium:'ground'},0,8),moves,goal,{prefix:true});
  assert.equal(plan.kind,'failure');
  assert.equal(plan.edits.placed,0);
});
