import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { PrivateHttpServer } from '../dist/daemon/index.js';
import { DaemonClient, StdioMcpBridge, lineTransport } from '../dist/bridge/index.js';
import { AUTONOMY_TIERS as T } from '../dist/body/autonomy-stack.js';
import { ERROR_CODES, LIMITS } from '../dist/contracts/index.js';
import { ProtocolWorld, protocolStack, data, OWNER, point as p, until } from '../test/offline-sim/protocol-763-harness.js';
import { shallowPool, drownAndRespawn, replayClock, replayPosition, replayWading } from '../test/offline-sim/replay-scenarios.js';

const wheatAgeZero = data.blocksByName.wheat.minStateId;
const distance = (a,b) => Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
const asJson = JSON.stringify;
const p95 = samples => samples.length ? Math.round(samples.slice().sort((a,b)=>a-b)[Math.ceil(samples.length*.95)-1]*100)/100 : null;
const benchmarkObjectives = 9;

// Measure Daemon ingress → cognitive lease, excluding desktop/stdio/network and execution.
function measureAdmission(core) {
  const context=new AsyncLocalStorage(), elapsed=[];
  const call=core.call.bind(core), acquire=core.arbiter.acquire.bind(core.arbiter);
  core.call=(name,...args)=>name==='run_script' ? context.run(performance.now(),()=>call(name,...args)) : call(name,...args);
  core.arbiter.acquire=(...args)=>{
    const lease=acquire(...args), started=context.getStore();
    if (args[2]===T.COGNITIVE_TASK && started!==undefined) elapsed.push(performance.now()-started);
    return lease;
  };
  return elapsed;
}

export async function openMcpFixture(world, opts={}) {
  const stack=await protocolStack(world,opts);
  const admission=measureAdmission(stack.core);
  const secret=randomBytes(32);
  let http,client,bridge,lines;
  const input=new PassThrough(),output=new PassThrough(), pending=new Map();
  let bytes=0, id=0, cursor=0, request=0;
  const close=async()=>{
    try { await bridge?.close(); await client?.close(); }
    finally {
      lines?.close(); input.destroy(); output.destroy();
      try { await http?.close(); } finally { await stack.close(); }
    }
  };
  try {
    http=await new PrivateHttpServer({core:stack.core,secret,port:0}).listen();
    client=new DaemonClient({port:http.port,secret,desktopCompact:true});
    output.on('data',chunk=>{ bytes+=Buffer.byteLength(chunk); });
    lines=createInterface({input:output});
    lines.on('line',line=>{
      const reply=JSON.parse(line);
      if (!pending.has(reply.id)) return;
      pending.get(reply.id)(reply); pending.delete(reply.id);
    });
    bridge=new StdioMcpBridge({client,desktopCompact:true}).start(lineTransport(input,output));
    const rpc=(method,params)=>new Promise(ok=>{
      pending.set(++id,ok);
      input.write(asJson({jsonrpc:'2.0',id,method,params})+'\n');
    });
    const init=await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'offline-bench',version:'1'}});
    assert.ok(init.result,asJson(init));
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const call=async(name,args={})=>{
      const frame=await rpc('tools/call',{name,arguments:args});
      assert.ok(frame.result?.content?.length && !frame.result.isError,asJson(frame));
      return JSON.parse(frame.result.content[0].text);
    };
    const events=async(wait_s=0)=>{
      const page=await call('get_events',{after:cursor,wait_s});
      cursor=page.next_cursor;
      return page;
    };
    const run=async(args,label='job')=>{
      const submission=await call('run_script',{
        ...(typeof args==='string' ? {code:args} : args),request_id:`${label}-${++request}`,processed_after:cursor,
      });
      if (submission.state!=='running') return submission;
      for (;;) {
        const page=await events(45);
        const terminal=page.events.find(e=>e.type==='job_finished' && e.job_id===submission.job_id);
        if (terminal) return terminal;
        if (page.gap) throw Error(`Receipt gap for ${label}`);
      }
    };
    const say=(text,seq)=>call('say',{text,reply_to:seq,request_id:`reply-${++request}`});
    return {stack,call,events,run,say,close,admission,flushedBytes:()=>bytes};
  } catch (err) { await close(); throw err; }
}

function farmingWorld() {
  const world=new ProtocolWorld({ columns:[-1,7,-1,2], inventory:{oak_planks:6,cobblestone:16,crafting_table:1} });
  const owner=world.player(OWNER,p(84.9,64,.5));
  for (let i=0;i<16;i++) world.player(`Decoy${i+1}`,p(3+i*4.75,64,-5.5));
  let blades=0;
  for (let row=0;row<3;row++) for (let i=0;i<9;i++) {
    const col=row%2===0 ? i : 8-i;
    const x=88+3*col, z=6+3*row;
    for (let dx=-1;dx<=1;dx++) for (let dz=-1;dz<=1;dz++) {
      if (dx===1 && dz===1) continue;
      const at=p(x+dx,64,z+dz);
      blades++; world.setBlock(at,'grass');
    }
    world.loot.set(`${x},64,${z}`,'wheat_seeds');
  }
  assert.equal(blades,216);
  assert.equal(world.loot.size,27);
  const crops=[];
  for (let x=86;x<90;x++) for (let z=-4;z<-1;z++) crops.push(p(x,64,z));
  const immature=p(90,64,-4);
  for (const crop of [...crops,immature]) world.setBlock(p(crop.x,63,crop.z),'farmland');
  world.setWheat(immature,3);
  const pool=shallowPool(world,92,18);
  return {world,owner,crops,immature,pool};
}

const rawCode=new RegExp(`\\b(?:${Object.values(ERROR_CODES).join('|')})\\b`);

export async function ownerChat(fixture,owner) {
  const {world,core}=fixture.stack;
  const lines=()=>world.trace.filter(e=>e.name==='chat_message');
  const tier1=()=>core.metricsSnapshot().smoothness.companion_chat.tier1_factual;
  let raw=0, redundant=0, deferrals=0;
  const latency=[];
  const cases=[
    ['你在哪？',true,()=>{ const q=fixture.stack.driver.snapshot().pos; return `我在水边，坐标 ${[q.x,q.y,q.z].map(Math.round).join('、')}。`; }],
    ['你在干啥？',true,()=>'我刚从浅水里出来。'],
    ['包里有小麦种子吗？',true,()=>world.count('wheat_seeds') ? `包里还有 ${world.count('wheat_seeds')} 颗。` : '包里没有种子了。'],
    ['快点挖啊',false,()=>'听到了。'],
    ['别做了停下',false,()=>'好，停下了。'],
  ];
  for (let i=0;i<cases.length;i++) {
    const [text,factual,answer]=cases[i], prior=lines().length, count=tier1(), from=core.events.seq;
    const start=performance.now();
    world.chat(owner,text);
    await until(()=>core.events.rows.some(({event})=>event.type==='query' && event.seq>from && event.text===text),`in-game owner query #${i+1}`);
    const query=core.events.rows.find(({event})=>event.type==='query' && event.seq>from && event.text===text).event;
    // A read-only turn probes normal admission before the Bridge acknowledges delivery.
    let localAnswered=false;
    if (i<4) {
      const probe=await fixture.run('return {ready:true};','chat-admission');
      if (probe.state==='deferred') deferrals++;
      const deadline=start+3500;
      while (lines().length===prior && performance.now()<deadline) await sleep(15);
      localAnswered=factual && tier1()>count;
      if (localAnswered) {
        await until(()=>lines().length>prior,`local Tier-1 send #${i+1}`);
        latency.push(lines()[prior].at-start);
      }
    } else {
      assert.equal(core.stopLatch.halted,true,'normalized owner stop must latch locally');
      localAnswered=query.local_acked===true;
    }
    // Process the numbered owner query before sending any needed host reply.
    await fixture.events();
    if (!localAnswered) {
      const beforeReply=lines().length;
      await fixture.say(answer(),query.seq);
      await until(()=>lines().length>beforeReply,`host reply #${i+1}`);
    }
    const sent=lines().slice(prior);
    raw+=sent.filter(packet=>rawCode.test(packet.message)).length;
    redundant+=sent.length-new Set(sent.map(e=>e.message)).size;
    if (i<3) await sleep(2550); // independent facts, not cooldown duplicates
    else if (i===3) await sleep(LIMITS.SAY_MIN_INTERVAL_MS+20);
  }
  return {owner_chat_raw_codes:raw,owner_chat_redundant_say:redundant,owner_chat_deferrals:deferrals,owner_chat_tier1_p95_ms:p95(latency)};
}

export async function stderrStress(fixture, far, air, uncertain) {
  const {world}=fixture.stack;
  for (const at of far) world.setBlock(at,'grass');
  world.setBlock(uncertain,'grass');
  world.omitBreakReceipt.add(`${uncertain.x},${uncertain.y},${uncertain.z}`);
  await until(()=>fixture.stack.driver.rawBlock(uncertain)?.name==='grass','stress block packets');
  const stress=await fixture.run(`const expect={reach:0,air:0};
for(const pos of ${asJson(far)}){
  const d=await mc.dig({pos,autoApproach:false});
  if(d.reason==='out_of_reach')expect.reach++;
}
for(const pos of ${asJson(air)}){
  const d=await mc.dig({pos,autoApproach:false});
  if(d.reason==='air')expect.air++;
}
const final=await mc.dig({pos:${asJson(uncertain)},autoApproach:false,timeoutMs:1000});
return {...expect,final};`,'stderr-stress');
  assert.equal(stress.returned?.reach,80,asJson(stress));
  assert.equal(stress.returned?.air,21,asJson(stress));
  assert.equal(stress.returned?.final?.effects,'unknown',asJson(stress));
  assert.match(stress.stderr ?? '',/"effects":"unknown"|UNCONFIRMED_EFFECT/);
  return stress;
}

// Independent wire fixture for one furnace. Fuel is consumed before any output;
// all slot changes go through 763 packets, not the client's inventory ledger.
class CaveTripWorld extends ProtocolWorld {
  constructor() {
    super({ spawn:p(.5,-56,.5), floor:-57, columns:[-1,1,-1,1], inventory:{ raw_iron:3, coal:1 } });
    for (let x=-5; x<=25; x++) for (let z=-3; z<=3; z++) {
      const floor = -57 + Math.min(8,Math.max(0,x));
      for (let y=-56; y<=floor; y++) this.setBlock(p(x,y,z),'stone');
      if (x<=5) this.setBlock(p(x,floor+4,z),'stone');
    }
    this.station=p(16,-48,2);
    this.setBlock(this.station,'furnace');
    this.furnace=Array(3).fill(null);
    this.fuel=0;
    this.smelted=0;
    this.pickupFaults=new Map();
  }

  onUse(q) {
    if (this.block(q.location)!=='furnace') { super.onUse(q); return; }
    this.send('acknowledge_player_digging',{ sequenceId:q.sequence });
    if (distance(this.eye(),p(this.station.x+.5,this.station.y+.5,this.station.z+.5))>4.5) return;
    this.window={ id:++this.windowId, kind:'furnace', items:this.furnace };
    this.send('open_window',{ windowId:this.window.id, inventoryType:13, windowTitle:JSON.stringify({ text:'Furnace' }) });
    this.sendWindow(this.window.id);
  }

  collect(entity) {
    if (!this.pickupFaults.has(entity.id)) { super.collect(entity); return; }
    const collector=this.pickupFaults.get(entity.id);
    if (collector) this.send('collect',{ collectedEntityId:entity.id,collectorEntityId:collector.id,pickupItemCount:entity.stack.count });
    this.removeEntity(entity);
  }

  advance(ticks=1) {
    for (let i=0; i<ticks; i++) {
      super.advance();
      if (this.window?.kind!=='furnace' || this.clockTicks%4!==0) continue;
      const [input,fuel,output]=this.furnace;
      if (input?.name!=='raw_iron') continue;
      if (!this.fuel && fuel?.name==='coal') {
        this.fuel=8;
        this.furnace[1]=fuel.count>1 ? { ...fuel,count:fuel.count-1 } : null;
      }
      if (!this.fuel) continue;
      this.fuel--;
      this.smelted++;
      this.furnace[0]=input.count>1 ? { ...input,count:input.count-1 } : null;
      this.furnace[2]={ name:'iron_ingot',count:(output?.count??0)+1 };
      this.sendWindow(this.window.id);
    }
  }
}

export async function runSurvivalJourneys(onStage=()=>{}) {
  const world=new CaveTripWorld(), f=await openMcpFixture(world);
  const {core}=f.stack;
  const pipeline=(steps,label)=>f.run({ pipeline:{ op:'start',silent:true,steps } },label);
  const run=(playbook,params,label)=>f.run({playbook,params},label);
  const reasonOf=job=>job.returned?.escalation?.reason ?? job.returned?.reason;
  try {
    assert.equal((await f.call('connect',{profile:'local'})).state,'ready');
    const {driver}=f.stack;
    assert.equal(world.pose.y,-56);
    const noHome=await run('travel',{intent:'retreat_home',silent:true},'no-home');
    assert.equal(reasonOf(noHome),'missing_home',asJson(noHome));

    const travelBudget={ route:'wilderness',maxBreak:0,maxPlace:0,timeoutMs:30_000 };
    const home=p(16.5,-48,.5);
    const first=await pipeline([
      { id:'climb',playbook:'travel',params:{ intent:'surface',surface:{ minY:-48 },...travelBudget } },
      { id:'home',playbook:'travel',params:{ intent:'overland',overland:{...home,range:1.5},...travelBudget } },
      { id:'smelt',playbook:'produce',params:{ method:'smelt',item:'iron_ingot',count:3,pollMs:200,maxPolls:25,autoPlaceFurnace:false },
        expect:{ item:'iron_ingot',min:3 } },
    ],'cave-to-furnace');
    assert.equal(first.plan_state,'completed',asJson({first,pose:world.pose}));
    assert.ok(distance(world.pose,home)<=1.5);
    assert.equal(world.smelted,3);
    assert.deepEqual(world.counts(),{iron_ingot:3});
    assert.equal(world.trace.filter(e=>e.name==='block_dig').length,0,'explicit zero break budget');
    assert.equal(world.trace.filter(e=>e.name==='block_place').length,1,'only the furnace interaction; no scaffold edits');
    onStage('cave-home-smelt');

    const chest=p(14,-48,-2);
    world.setBlock(chest,'chest');
    await until(()=>driver.rawBlock(chest)?.name==='chest','chest block arrived');
    const peek=await run('survey',{target:'chest',inspect:true},'inspect-chest');
    assert.equal(peek.returned?.candidates?.[0]?.contents,'inspected_empty',asJson(peek));
    world.send('unload_chunk',{chunkX:0,chunkZ:-1});
    await until(()=>driver.knownContainers(16).some(c=>c.stale),'unloaded chest memory marked stale');
    world.sendColumns();
    await until(()=>driver.rawBlock(chest)?.name==='chest','chest chunk reloaded');
    const remembered=await run('survey',{target:'#containers',inspect:false},'cached-chest');
    assert.equal(remembered.returned?.candidates?.[0]?.contents,'cached_stale',asJson(remembered));

    const epoch=core.epoch, deathPose={...world.pose}, lost=world.count('iron_ingot');
    world.respawnAt=p(8.5,-48,-1.5);
    world.setHealth(0);
    await until(()=>world.life===1 && core.epoch>epoch && core.state==='ready','new epoch after cave-trip death',7000);
    await f.events();
    assert.equal(world.count('iron_ingot'),0,'respawn starts with no recovered stock');
    const hint=driver.snapshot().lastDeathHint;
    assert.ok(hint?.pos && distance(hint.pos,deathPose)<0.1,'the driver supplied the prior-life point, not the respawn position');
    const deathPos=hint.pos;
    const found=world.drop(p(17.5,-48,.5),'iron_ingot',lost);
    await until(()=>f.stack.driver.droppedItems(18).some(d=>d.id===found.id),'new-epoch drop visible');
    const second=await pipeline([
      { id:'approach',playbook:'travel',params:{ to:deathPos,route:'safe',range:4 } },
      { id:'look',playbook:'survey',params:{ kind:'drops',deathPos } },
      { id:'pickup',playbook:'gather',params:{ recoverDrops:true,item:'iron_ingot',count:lost },
        expect:{ item:'iron_ingot',min:lost } },
    ],'recover-after-respawn');
    assert.equal(second.plan_state,'completed',asJson({second,pose:world.pose}));
    assert.equal(world.count('iron_ingot'),lost);
    assert.ok(world.trace.some(e=>e.name==='collect' && e.life===1 && e.collectedEntityId===found.id && e.collectorEntityId===world.selfId));
    const {confirmed_outputs}=await f.call('status',{plan_id:second.plan_id});
    assert.deepEqual(confirmed_outputs.pickup.confirmed,{iron_ingot:lost});
    onStage('drop-recovery');

    const recoveryArgs={ recoverDrops:true,anchor:deathPos,item:'diamond',count:1,silent:true };
    const bystander=world.player('Bystander',p(15.5,-48,.5));
    const losses={};
    for (const [reason,at,other] of [['drop_vanished',p(21.5,-48,.5),null],['collected_by_other',bystander.at,bystander]]) {
      const drop=world.drop(at,'diamond');
      world.pickupFaults.set(drop.id,other);
      await until(()=>driver.droppedItems(16).some(d=>d.id===drop.id),`tracked ${reason} target`);
      const failed=await run('gather',recoveryArgs,reason);
      assert.equal(reasonOf(failed),reason,asJson(failed));
      assert.equal(world.count('diamond'),0,'no pickup without a self collection and positive inventory delta');
      losses[reason]=reasonOf(failed);
    }

    const blade=(x,z)=>p(x,-48,z);
    for (const at of [blade(17,1),blade(18,1)]) {
      world.setBlock(at,'grass');
      world.loot.set(`${at.x},${at.y},${at.z}`,'wheat_seeds');
    }
    await until(()=>driver.rawBlock(blade(17,1))?.name==='grass','budget targets loaded');
    const short=await run('gather',{item:'wheat_seeds',block:'grass',count:2,maxBreakBudget:1,radius:8,route:'safe',silent:true},'break-budget');
    assert.equal(reasonOf(short),'break_budget_exhausted',asJson(short));
    assert.ok(world.count('wheat_seeds')<=1,'cannot confirm two drops from one authorized break');
    assert.equal([blade(17,1),blade(18,1)].filter(at=>world.block(at)==='grass').length,1);

    const metrics=core.metricsSnapshot(), sources=metrics.tokens_and_payload.script_source;
    assert.equal(sources.inline_jobs,0);
    assert.equal(sources.pipeline_jobs,2);
    const inlineSteps=metrics.smoothness.foreground.inline.steps;
    assert.equal(inlineSteps,0);
    return { inline_jobs:sources.inline_jobs, inline_steps:inlineSteps, pipeline_jobs:sources.pipeline_jobs, smelted:world.smelted, recovered:lost,
      start_y:-56, recovery_epoch:core.epoch, actual_flushed_utf8_bytes:f.flushedBytes(),
      edges:{ missing_home:reasonOf(noHome), chest:remembered.returned.candidates[0].contents, ...losses, budget:reasonOf(short) } };
  } finally { await f.close(); }
}

export async function runOfflineBenchmark({onStage=()=>{}}={}) {
  const {world,owner,crops,immature,pool}=farmingWorld();
  const f=await openMcpFixture(world,{ownerAck:true});
  const {core}=f.stack;
  const playbook_failures=[];
  let objectives_completed=0;
  let clock;
  const cap=id=>core.metricsSnapshot().smoothness.capabilities[id]?.calls ?? 0;
  const completed=label=>{ objectives_completed++; onStage(label); };
  const named=async (playbook,params,meetsGoal,goal=playbook)=>{
    const first=await f.run({playbook,params},goal);
    if (first.returned_preview && !first.returned) {
      const rescued=await f.call('status',{job_id:first.job_id});
      Object.assign(first,rescued);
    }
    const achieved=meetsGoal();
    if (!achieved || first.state!=='ok' || first.returned?.status!=='ok') {
      const reason=first.returned?.escalation?.reason ?? first.returned?.reason ?? first.error?.code ??
        (first.returned?.status==='ok' ? 'objective_not_met' : first.returned?.status ?? first.state);
      playbook_failures.push({objective:goal,playbook,reason});
    }
    assert.equal(playbook_failures.length,0,
      `${goal} must finish via ${playbook}: ${asJson({failure:playbook_failures.at(-1),receipt:first,pose:world.pose,inventory:world.counts()})}`);
    return first.api_calls ?? 0;
  };
  try {
    const connected=await f.call('connect',{profile:'local'});
    assert.equal(connected.state,'ready');
    await until(()=>Object.values(f.stack.driver.bot.entities).filter(e=>e.type==='player').length>=18,'owner plus 16 tracking decoys');
    assert.ok(Math.abs(distance(world.pose,owner.at)-84.4)<.01);
    const initial=f.stack.driver.nearbyEntities(96);
    assert.equal(initial.filter(e=>e.type==='player' && e.distance<84.4).length,16);
    await named('travel',{player:OWNER,silent:true},()=>distance(world.pose,owner.at)<=2.5);
    completed('travel');

    assert.deepEqual(world.counts(),{oak_planks:6,cobblestone:16,crafting_table:1});
    await named('produce',{item:'stone_hoe',count:2,silent:true},()=>world.count('stone_hoe')===2);
    completed('produce');

    const beforeDigs=cap('mc.dig'), startSeeds=world.count('wheat_seeds');
    const gather_api_calls=await named('gather',{item:'wheat_seeds',blocks:['grass'],net_gain:27,radius:40,maxBreakBudget:216,route:'safe',silent:true},
      ()=>world.count('wheat_seeds')-startSeeds===27);
    const gather_digs=cap('mc.dig')-beforeDigs;
    completed('gather');

    const start=await f.run(`return await mc.move({to:{x:87.5,y:64,z:-.5},range:1,route:'safe',timeoutMs:25000});`,'farm-approach');
    assert.equal(start.returned?.reached,true,asJson(start));
    const immatureState=world.stateAt(immature);
    await named('tend',{target:'wheat',action:'replant',limit:12,radius:10,silent:true},
      ()=>crops.every(at=>world.stateAt(at)===wheatAgeZero),'plant');
    for (const at of crops) world.setWheat(at,7);
    await until(()=>f.stack.driver.rawBlock(crops.at(-1))?.metadata===7,'harvest inputs tracked');
    const harvestDigs=world.trace.length;
    await named('tend',{target:'wheat',action:'harvest',limit:12,radius:10,silent:true},
      ()=>crops.every(at=>world.stateAt(at)===wheatAgeZero),'harvest-replant');
    assert.equal(world.stateAt(immature),immatureState);
    assert.equal(world.trace.slice(harvestDigs).filter(e=>e.name==='block_change' && e.type===0 && e.location.y===64).length,12);
    completed('farm');

    world.stopTicks();
    await drownAndRespawn(f.stack,pool,p(92.5,64,16.5));
    clock=replayClock();
    const wade=await replayWading(f.stack,pool,{withDrowned:true,clock,startJob:()=>f.run('await mc.wait({durationMs:1400});return "finished";','post-respawn')});
    assert.equal(wade.ticks,3600);
    completed('respawn-wade');

    await replayPosition(f.stack,p(92.5,64,16.5));
    // Deliberate no-material craft: a real not-sent issue gives the chat code a
    // fresh raw reason to translate instead of leaving the leakage check vacuous.
    const issue=await f.run(`return await mc.window({action:'craft',item:'stone_hoe',count:1,useTable:false});`,'chat-context');
    assert.equal(issue.error?.code,'BAD_ARGUMENT',asJson(issue));
    const chat=await ownerChat(f,owner);
    completed('owner-chat');

    const far=Array.from({length:80},(_,i)=>p(102+i%10,64,18+Math.floor(i/10)));
    const air=Array.from({length:21},(_,i)=>p(92+i,70,16));
    await stderrStress(f,far,air,p(93,64,16));
    completed('stderr-stress');

    clock.close(); clock=null;
    const v53_journeys=await runSurvivalJourneys(completed);
    const snapshot=core.metricsSnapshot(), payload=snapshot.tokens_and_payload, smooth=snapshot.smoothness;
    assert.equal(objectives_completed,benchmarkObjectives);
    return {
      est_total_tokens:payload.est_total_tokens,
      est_tokens_per_job:snapshot.diagnosis.token_efficiency.est_tokens_per_job,
      actual_flushed_utf8_bytes:f.flushedBytes(),
      mcp_calls:payload.mcp_calls_total,
      inline_jobs:payload.script_source.inline_jobs,
      playbook_jobs:payload.script_source.playbook_jobs,
      recovery_lookups:smooth.receipt_outcomes.recovery_lookups,
      stderr_generated_chars:payload.stderr_generated_chars,
      stderr_emitted_bytes:payload.stderr_emitted_bytes,
      gather_api_calls,gather_digs,
      false_drowning_cancellations:wade.false_drowning_cancellations,
      false_tier30_preemptions:wade.false_tier30_preemptions,
      tier1_factual_count:smooth.companion_chat.tier1_factual,
      ...chat,
      local_admission_p95_ms:p95(f.admission),
      lease_to_first_input_p95_ms:smooth.body_timeline.lease_to_first_input_ms.p95_ms,
      playbook_failures,v53_journeys,objectives_completed,objectives_total:benchmarkObjectives,
    };
  } finally { try { await f.close(); } finally { clock?.close(); } }
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const {values}=parseArgs({options:{out:{type:'string'}}});
  const report=await runOfflineBenchmark({onStage:stage=>console.error(`[offline-bench] completed ${stage}`)});
  const json=JSON.stringify(report,null,2)+'\n';
  if (values.out) await writeFile(values.out,json);
  process.stdout.write(json);
}
