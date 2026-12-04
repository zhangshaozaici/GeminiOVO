import assert from 'node:assert/strict';
import test from 'node:test';
import { ProtocolWorld, protocolStack, point as p, until } from './protocol-763-harness.js';
import { replayPosition } from './replay-scenarios.js';
import { Goals } from '../../dist/body/navigation/index.js';

async function ready(t,world) {
  const stack=await protocolStack(world);
  t.after(()=>stack.close());
  assert.equal((await stack.core.call('connect',{profile:'local'})).state,'ready');
  let request=0;
  return {...stack, async move(args) {
    const r=await stack.core.call('run_script',{
      code:`return await mc.move(${JSON.stringify({route:'safe',timeoutMs:7000,...args})});`,
      request_id:`terrain-${++request}`,
    });
    const done=r.state==='running' ? await stack.core.jobs.get(r.job_id).done : r;
    assert.equal(done.state,'ok',JSON.stringify(done));
    return done.returned;
  }};
}

for (const direction of [1,-1]) test(`763 navigation: coastal exit and hill, direction ${direction}`,{timeout:12_000},async t=>{
  const x=direction===1?158:162, z=-126;
  const world=new ProtocolWorld({floor:60,spawn:p(x+.5,62,z+.5),columns:[8,11,-10,-7]});
  for (let lane=-2;lane<=2;lane++) {
    world.setBlock(p(x,61,z+lane),'stone');
    world.setBlock(p(x,62,z+lane),'water');
    for (let step=1;step<=4;step++) for (let y=61;y<=61+step;y++)
      world.setBlock(p(x+step*direction,y,z+lane),'stone');
  }
  const s=await ready(t,world);
  const to=p(x+4*direction+.5,66,z+.5);
  const r=await s.move({to,range:.6});
  assert.equal(r.reached,true,JSON.stringify(r));
  assert.equal(world.pose.y,66);
  assert.equal(r.edits.placed+r.edits.broken,0);
  const firstDry=world.path.findIndex(q=>direction*(q.x-(x+.5))>=1 && q.y>=63);
  assert.ok(firstDry>=0);
  assert.equal(world.path.slice(firstDry).some(q=>q.y<62.9),false,'no return into the failed entrance');
});

test('763 navigation: cave and bridge deck have independent support layers', {timeout:12_000},async t=>{
  const world=new ProtocolWorld();
  for (let x=0;x<=8;x++) for (const z of [-1,0,1]) world.setBlock(p(x,67,z),'stone');
  const s=await ready(t,world);
  const travel=to=>s.move({to,range:.55});
  assert.equal((await travel(p(7.5,64,.5))).reached,true);
  assert.ok(world.path.every(q=>q.y<66));
  await replayPosition(s,p(.5,68,.5));
  const deck=world.path.length;
  assert.equal((await travel(p(7.5,68,.5))).reached,true);
  assert.ok(world.path.slice(deck).every(q=>q.y>=67.9));
});

test('763 navigation: near finds the face of reachable hill grass, not the cell centre', {timeout:12_000},async t=>{
  const world=new ProtocolWorld();
  const grass=p(4,66,0);
  for (let x=2;x<=4;x++) for (let y=64;y<64+Math.min(2,x-1);y++)
    world.setBlock(p(x,y,0),'dirt');
  world.setBlock(grass,'grass');
  const s=await ready(t,world);
  await until(()=>s.driver.rawBlock(grass)?.name==='grass','loaded work face');
  const r=await s.move({near:grass,range:2,maxBreak:0,maxPlace:0});
  assert.equal(r.reached,true,JSON.stringify(r));
  assert.equal(world.block(grass),'grass');
});

test('763 navigation: sealed room terminates within one second and sends no edits', {timeout:10_000},async t=>{
  const world=new ProtocolWorld();
  for (let x=-1;x<=3;x++) for (let z=-1;z<=1;z++) {
    world.setBlock(p(x,66,z),'bedrock');
    if (x===-1 || x===1 || x===3 || z!==0) for (const y of [64,65])
      world.setBlock(p(x,y,z),'bedrock');
  }
  const s=await ready(t,world);
  const before=performance.now();
  const r=await s.move({to:p(2.5,64,.5),range:.5});
  const elapsed=performance.now()-before;
  assert.equal(r.reached,false,JSON.stringify(r));
  assert.ok(['no_path','no_stance'].includes(r.reason),JSON.stringify(r));
  assert.equal(r.edits.placed+r.edits.broken,0);
  assert.ok(elapsed<=1000,elapsed);
  t.diagnostic(`sealed room: ${elapsed.toFixed(2)} ms`);
});

test('763 navigation: the wet short-step reuses the real placement transaction and lands dry', {timeout:15_000},async t=>{
  const world=new ProtocolWorld({inventory:{cobblestone:1}});
  world.setBlock(p(0,64,0),'water');
  world.setBlock(p(1,63,0),'air');
  for (let x=-1;x<=3;x++) for (let y=64;y<=68;y++) {
    for (const z of [-1,1]) world.setBlock(p(x,y,z),'bedrock');
    if (x===-1) world.setBlock(p(x,y,0),'bedrock');
    if (x>=2 && y<=65) world.setBlock(p(x,y,0),'stone');
  }
  const s=await ready(t,world);
  const r=await s.driver.navigateShortStep(Goals.dryShore(p(1,65,0)),{maxPlace:1,maxDropDown:0},{
    guard(){},timeoutMs:6000,
  });
  assert.equal(r.reached,true,JSON.stringify(r));
  assert.equal(r.effects,'confirmed');
  assert.equal(r.edits.placed,1);
  assert.equal(world.block(p(0,64,0)),'water');
  assert.equal(world.block(p(1,64,0)),'cobblestone');
  assert.equal(world.count('cobblestone'),0);
});

test('763 safe move: natural shore foothold respects zero budget and protected cells', {timeout:20_000},async t=>{
  for (const protectedCell of [false,true]) await t.test(protectedCell?'protected bank':'open bank',async t=>{
    const world=new ProtocolWorld({inventory:{cobblestone:1}});
    const foothold=p(1,64,0);
    world.setBlock(p(0,64,0),'water');
    world.setBlock(p(1,63,0),'air');
    for (let x=-1;x<=3;x++) for (let y=64;y<=68;y++) {
      for (const z of [-1,1]) world.setBlock(p(x,y,z),'bedrock');
      if (x===-1) world.setBlock(p(x,y,0),'bedrock');
      if (x>=2 && y<=65) world.setBlock(p(x,y,0),'tuff');
    }
    const s=await ready(t,world);
    if (protectedCell) s.body.blockPolicy.addProtectedRegion({
      id:'shore',worldProfile:'local',dimension:'overworld',min:foothold,max:foothold,
    });
    const to=p(1.5,65,.5), opts={to,range:.35,timeoutMs:3500};
    const defaultSafe=await s.move(opts);
    assert.equal(defaultSafe.reached,false);
    assert.equal(world.block(foothold),'air');
    const zero=await s.move({...opts,maxBreak:0,maxPlace:0});
    assert.equal(zero.reached,false);
    assert.equal(world.block(foothold),'air');
    const adapted=await s.move({...opts,maxPlace:1});
    assert.equal(adapted.reached,!protectedCell,JSON.stringify(adapted));
    assert.deepEqual(adapted.edits,{ broken:0,placed:protectedCell?0:1,opened:0 });
    assert.equal(world.block(foothold),protectedCell?'air':'cobblestone');
    assert.equal(world.trace.filter(e=>e.dir==='out' && e.name==='block_place').length,protectedCell?0:1);
  });
});

test('763 navigation: a ravine links parkour, bridge and an engineered ascent', {timeout:30_000},async t=>{
  const world=new ProtocolWorld({spawn:p(-2.5,64,.5),floor:61,inventory:{cobblestone:9}});
  for (let x=-5;x<=14;x++) {
    if (x<=0 || [3,4,11,12,13,14].includes(x)) world.setBlock(p(x,63,0),'stone');
    for (const z of [-1,1]) for (let y=62;y<=69;y++) world.setBlock(p(x,y,z),'bedrock');
  }
  for (const x of [12,13,14]) for (const y of [64,65]) world.setBlock(p(x,y,0),'stone');
  const s=await ready(t,world);
  const r=await s.driver.navigate(Goals.dryShore(p(13,66,0)),{mode:'wilderness',maxBreak:0,maxPlace:9,maxDropDown:0},{
    guard(){},timeoutMs:25_000,
  });
  const placements=world.trace.filter(e=>e.name==='block_place').map(e=>[e.location,e.direction]);
  assert.equal(r.reached,true,JSON.stringify({r,placements}));
  assert.equal(r.effects,'confirmed');
  assert.equal(world.block(p(1,63,0)),'air','the first gap was jumped');
  assert.equal(world.block(p(8,63,0)),'cobblestone','the wide crossing was bridged');
  assert.equal(world.block(p(11,64,0)),'cobblestone','the exit needed an engineered step');
});

test('763 navigation: an eight-block cliff verifies the full ascent before the first placement', {timeout:22_000},async t=>{
  for (const stock of [4,8]) await t.test(`${stock} scaffold blocks`,async fixture=>{
    const world=new ProtocolWorld({spawn:p(.5,80,.5),floor:79,inventory:{cobblestone:stock}});
    for (let x=-1;x<=3;x++) for (let y=80;y<=90;y++) {
      for (const z of [-1,1]) world.setBlock(p(x,y,z),'bedrock');
      if (x===-1 || x>0 && y<88) world.setBlock(p(x,y,0),'stone');
    }
    const s=await ready(fixture,world);
    const r=await s.driver.navigate(Goals.dryShore(p(2,88,0)),{mode:'wilderness',maxPlace:8,maxBreak:0,allowBridge:false},{
      guard(){},timeoutMs:12_000,
    });
    const writes=world.trace.filter(e=>e.dir==='out' && e.name==='block_place').length;
    assert.equal(r.reached,stock===8,JSON.stringify({r,writes}));
    if (stock===4) assert.equal(writes,0);
    else {
      assert.equal(r.effects,'confirmed');
      assert.ok(writes>=7 && writes<=8);
      assert.equal(world.count('cobblestone'),8-writes);
      assert.equal(world.pose.y,88);
    }
  });
});

test('763 journey: overland follows the hill, while surface leaves the cave for verified sky',{timeout:22_000},async t=>{
  const world=new ProtocolWorld();
  for(let x=-2;x<=7;x++) for(let z=-2;z<=2;z++) {
    world.setBlock(p(x,67,z),'stone');
    if(x>=5) for(let y=68;y<68+(x-4);y++) world.setBlock(p(x,y,z),'stone');
  }
  const s=await ready(t,world);
  const exterior=await s.move({surface:{minY:64,skyClearance:12},maxBreak:0,maxPlace:0});
  assert.equal(exterior.reached,true,JSON.stringify(exterior));
  assert.notDeepEqual([Math.floor(exterior.pos.x),Math.floor(exterior.pos.z)],[0,0]);
  await replayPosition(s,p(3.5,68,.5));
  const start=world.path.length;
  const overland=await s.move({overland:{x:7.5,z:.5,range:.55},maxBreak:0,maxPlace:0});
  assert.equal(overland.reached,true,JSON.stringify(overland));
  assert.equal(world.pose.y,71);
  assert.ok(world.path.slice(start).every(q=>q.y>=67.99),'the route must not take the cave underneath the hill');
  assert.deepEqual(overland.edits,{broken:0,placed:0,opened:0});
});

test('763 journey: excavated stairs reach depths two and five without skipping a tread',{timeout:32_000},async t=>{
  for(const depth of [2,5]) await t.test(`${depth} levels`,async fixture=>{
    const world=new ProtocolWorld({floor:53,inventory:{iron_pickaxe:1}});
    for(let x=-1;x<=depth+1;x++) for(let y=55;y<=69;y++) {
      world.setBlock(p(x,y,-1),'bedrock');world.setBlock(p(x,y,1),'bedrock');
      const tread=64-x;
      if(x===0 && (y===64 || y===65)) continue;
      world.setBlock(p(x,y,0),x>=1 && x<=depth && y>=tread && y<tread+3?'stone':'bedrock');
    }
    const s=await ready(fixture,world);
    const r=await s.move({level:{y:64-depth,near:{x:depth+.5,z:.5},range:.6},route:'wilderness',
      maxBreak:depth*3,maxPlace:0,timeoutMs:12_000});
    assert.equal(r.reached,true,JSON.stringify(r));
    assert.deepEqual(r.edits,{broken:depth*3,placed:0,opened:0});
    assert.equal(world.pose.y,64-depth);
    assert.ok(r.timing.firstInputMs>=0 && r.timing.firstInputMs<r.timing.totalMs,JSON.stringify(r.timing));
    for(let n=1;n<=depth;n++) {
      assert.equal(world.block(p(n,63-n,0)),'bedrock');
      assert.ok(world.path.some(q=>Math.floor(q.x)===n && Math.abs(q.y-(64-n))<.01));
    }
    assert.equal(world.trace.filter(e=>e.dir==='out' && e.name==='block_place').length,0);
  });
});

test('763 journey: a one-block shaft lowers by gravity onto a proved floor',{timeout:14_000},async t=>{
  const world=new ProtocolWorld({floor:53,inventory:{iron_pickaxe:1}});
  for(const x of [-1,0,1,2]) for(const z of [-1,0,1]) for(let y=60;y<=67;y++) {
    if(z===0 && (x===0 && [64,65].includes(y) || x===1 && [63,64,65].includes(y))) continue;
    world.setBlock(p(x,y,z),x===0 && z===0 && y===63?'stone':'bedrock');
  }
  const s=await ready(t,world);
  const r=await s.move({level:{y:63,near:{x:.5,z:.5},range:.3},route:'wilderness',maxBreak:1,maxPlace:0});
  assert.equal(r.reached,true,JSON.stringify(r));
  assert.deepEqual(r.edits,{broken:1,placed:0,opened:0});
  assert.equal(world.pose.y,63);
  assert.equal(world.block(p(0,62,0)),'bedrock');
  assert.equal(world.block(p(0,63,0)),'air');
  assert.ok(world.path.every(q=>Math.abs(q.x-.5)<.2),'the verified shaft did not steer out past the lip');
});

test('763 move deadline during a sent cut is move_timeout with unknown effects',{timeout:10_000},async t=>{
  const world=new ProtocolWorld({inventory:{iron_pickaxe:1}});
  for (let x=-1;x<=3;x++) for (let y=64;y<=66;y++) {
    world.setBlock(p(x,y,-1),'bedrock');world.setBlock(p(x,y,1),'bedrock');
    if (x===-1 || x===3 || y===66) world.setBlock(p(x,y,0),'bedrock');
  }
  world.setBlock(p(1,64,0),'stone');world.setBlock(p(1,65,0),'stone');
  world.omitBreakReceipt.add('1,65,0');
  const s=await ready(t,world);
  const r=await s.move({to:p(2.5,64,.5),range:.4,route:'wilderness',maxBreak:2,maxPlace:0,timeoutMs:1200});
  assert.equal(r.reason,'move_timeout',JSON.stringify(r));
  assert.equal(r.effects,'unknown');
  assert.equal(r.edits.broken,0);
  assert.ok(world.trace.some(e=>e.dir==='out' && e.name==='block_dig' && e.status===0));
  assert.ok(world.pose.x<1);
});
