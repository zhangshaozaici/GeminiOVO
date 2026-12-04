import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac,randomBytes } from 'node:crypto';
import { EventLog,RuntimeStateTracker,DaemonCore,PrivateHttpServer,ActionArbiter,MissionSupervisor } from '../../dist/daemon/index.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { createMutationRecord } from '../../dist/body/action-txn.js';
import { API_VERSION,PROTOCOL_VERSION,LIMITS,SCRIPT_CAPABILITIES,ContractError,ERROR_CODES as E,classifyReceipt } from '../../dist/contracts/index.js';
import { CommandPolicy,OwnerRegistry } from '../../dist/policy/index.js';

test('leases and capability operations share the same mutation record through a reflex pause',async t=>{
  for (const [stage,expected] of [['before','confirmed'],['motion','confirmed'],['settled','confirmed'],['pending','unknown'],['fence','unknown']]) {
    await t.test(stage,async()=>{
      const body=new FakeBodyAdapter(), arbiter=new ActionArbiter(body);
      await body.connect('local',1);
      const lease=arbiter.acquire('test',1);
      const record=createMutationRecord(), op={mutationRecord:record}, entered=Promise.withResolvers();
      const pos={x:2,y:64,z:1};
      body.verifier.hasActiveWriteFence=current=>current===record && stage==='fence';
      const action=arbiter.execute(lease,true,ctx=>{
        assert.equal(ctx.mutationRecord,record);
        assert.equal(lease.mutationRecord,record);
        if (stage!=='before') {
          record.markInput();
          record.recordObservedPose(pos);
        }
        if (stage==='settled' || stage==='pending') {
          const handle=record.beginMutation({kind:'slot'});
          if (stage==='settled') record.confirmMutation(handle);
        }
        return new Promise((_,reject)=>{
          ctx.signal.addEventListener('abort',()=>reject(new ContractError(E.INTERRUPTED,'paused',{
            details:stage==='before' ? {dispatch:'notSent'} : {dispatch:'sent'},
          })),{once:true});
          entered.resolve();
        });
      },op);
      await entered.promise;
      await arbiter.suspend(lease);
      assert.equal(arbiter.resume(lease),true);
      const receipt=await action;
      assert.equal(receipt.reason,'paused_by_reflex');
      assert.equal(receipt.effects,expected);
      assert.equal(classifyReceipt(receipt).canContinue,expected==='confirmed');
      if (stage==='before' || stage==='motion') assert.equal(receipt.dispatch,'notSent');
      if (stage==='motion') assert.deepEqual(receipt.pos,pos);
      if (stage==='settled') assert.equal(receipt.dispatch,'sent');
      arbiter.release(lease);
    });
  }
});

test('stop, epoch change, disconnect and expiry settle a waiting reservation without dispatch',async t=>{
  for (const mode of ['stop','targeted','epoch','disconnect','expiry']) await t.test(mode,async t=>{
    let runnerStarts=0;
    const core=new DaemonCore({body:new FakeBodyAdapter(),reflexAdmissionWaitMs:0,
      bodyReservationMs:mode==='expiry' ? 25 : 2_000,runner:{start(){ runnerStarts++; throw new Error('must not dispatch'); }}});
    t.after(()=>core.close());
    await core.call('connect',{profile:'local'});
    const hold=core.arbiter.acquire('reflex',core.epoch,AUTONOMY_TIERS.BODY_MAINTENANCE,{nonPreemptible:true});
    const args={request_id:'reserved',code:'return 1;'};
    const waiting=await core.call('run_script',args);
    assert.equal(waiting.phase,'waiting_for_body');
    const job=core.active;
    if (mode==='stop') await core.call('stop');
    if (mode==='targeted') {
      await core.call('stop',{job_id:job.id});
      assert.equal(core.arbiter.lease,hold,'targeted stop preserves the reflex');
    }
    if (mode==='epoch') core.bumpEpoch('dimension');
    if (mode==='disconnect') await core.call('disconnect');
    const receipt=await job.done;
    core.arbiter.release(hold);
    assert.equal(receipt.state,mode==='expiry'?'error':'stopped');
    assert.equal(receipt.dispatch,'notSent');
    assert.equal(receipt.effects,'confirmed');
    assert.equal(receipt.error.code, mode==='expiry' ? E.TIMEOUT : mode==='epoch' ? E.EPOCH_STALE : E.INTERRUPTED);
    assert.equal(runnerStarts,0);
    assert.equal(core.active,null);
    assert.equal((await core.call('run_script',args)).final_event_seq,receipt.final_event_seq);
    assert.equal(core.events.read().events.filter(e=>e.type==='job_finished' && e.job_id===job.id).length,1);
  });
});

test('a preemptible combat reflex yields its dry lease when a job is reserved',async t=>{
  const body=new FakeBodyAdapter(), entered=Promise.withResolvers();
  const core=new DaemonCore({body,reflexAdmissionWaitMs:10,ambientChat:false});
  t.after(()=>core.close());
  await core.call('connect',{profile:'local'});
  body.execute=(_id,_args,ctx)=>new Promise(resolve=>{
    assert.equal(ctx.isReflex,true);
    ctx.mutationRecord.markInput();
    ctx.signal.addEventListener('abort',()=>resolve({
      status:'blocked',reason:'interrupted',effects:'confirmed',hits:1,confirmedHits:0,killCredit:null,
    }),{once:true});
    entered.resolve(ctx);
  });
  const reflex=core.runReflex({epoch:core.epoch,stopGeneration:core.stopLatch.stopGeneration,
    tier:AUTONOMY_TIERS.COMBAT_DEFENSE,id:'mc.attack',args:{target:'zombie'}});
  const ctx=await entered.promise;
  const waiting=await core.call('run_script',{request_id:'after-combat',code:'return 11;'});
  assert.equal(waiting.phase,'waiting_for_body');
  await reflex;
  assert.equal(ctx.signal.aborted,true);
  assert.equal((await core.jobs.get(waiting.job_id).done).returned,11);
  assert.equal(core.arbiter.dirty,false);
});

test('uncredited melee does not fence the next write; unsettled combat inventory does',async t=>{
  const body=new FakeBodyAdapter(), core=new DaemonCore({body,ambientChat:false});
  t.after(()=>core.close());
  await core.call('connect',{profile:'local'});
  let pendingDebit=false, writes=0;
  body.execute=(id,_args,op)=>{
    if (id==='mc.attack') {
      op.mutationRecord.markInput();
      if (pendingDebit) op.mutationRecord.beginMutation({kind:'slot'});
      return { status:'unconfirmed',effects:'unknown',dispatch:'sent',reason:'unconfirmed_hit',
        hits:1,shotsFired:0,confirmedHits:0,killCredit:null };
    }
    writes++;
    return { effects:'confirmed' };
  };
  const code=`
    const attack=await mc.attack({target:'zombie'});
    try { await mc.use({via:'held'}); } catch {}
    return attack;
  `;
  for (pendingDebit of [false,true]) {
    const receipt=await core.call('run_script',{request_id:'melee-'+pendingDebit,code});
    assert.equal(receipt.effects,pendingDebit ? 'unknown' : 'confirmed');
    assert.equal(receipt.returned.confirmedHits,0);
    assert.equal(receipt.returned.killCredit,null);
    assert.equal(writes,1);
  }
});

test('attention delivers standalone terminal receipts but not acknowledged receipts or inner plan jobs', async t=>{
  const core=new DaemonCore({ body:new FakeBodyAdapter(),eventLog:new EventLog({ capacity:5 }) });
  t.after(()=>core.close());
  const after=core.events.seq;
  const waiting=core.call('get_events',{ after,wait_s:1,wait_mode:'attention' },{ client:'driver-a' });
  core.events.append('job_finished',{ plan_id:'p1',job_id:'inner',state:'ok',effects:'confirmed' });
  const finish=core.events.append('job_finished',{
    daemon_instance_id:core.instanceId,job_id:'standalone',state:'ok',effects:'confirmed',
  });
  const page=await waiting;
  assert.deepEqual(page.events.map(e=>e.job_id),['standalone']);
  assert.equal(page.next_cursor,finish.seq);
  const ack={ ack_job_id:finish.job_id,ack_final_seq:finish.seq };
  const read=(args,opts)=>core.call('get_events',{ after,wait_s:0,wait_mode:'attention',...args },opts);
  assert.equal((await read(ack,{ client:'driver-a' })).events.length,0);
  const delivered=[{ ...ack,job_id:finish.job_id,final_event_seq:finish.seq,daemon_instance_id:core.instanceId }];
  assert.equal((await read({}, { client:'driver-a',delivered })).events.length,0);
  assert.equal((await read({}, { client:'driver-b',delivered })).events.length,1);
  core.events.append('job_finished',{ job_id:'stopped',state:'stopped',effects:'confirmed' });
  assert.deepEqual((await read(ack)).events.map(e=>e.job_id),['stopped']);
  for (let i=0;i<4;i++) core.events.append('plan_finished',{ plan_id:'completed-'+i });
  assert.equal((await read(ack)).gap,true,'evicting an attention receipt reports a gap');
});

test('attention wakes immediately for both offline transitions and disconnected events', async t=>{
  const core=new DaemonCore({ body:new FakeBodyAdapter() });
  t.after(()=>core.close());
  await core.call('connect',{ profile:'local' });
  for (const [type,trigger] of [
    ['connection',()=>core.call('disconnect')],
    ['disconnected',()=>core.events.append('disconnected')],
  ]) {
    const wait=core.call('get_events',{ after:core.events.seq,wait_s:45,wait_mode:'attention' });
    const transition=trigger();
    const page=await Promise.race([wait,new Promise(resolve=>setImmediate(resolve))]);
    assert.equal(page?.events[0]?.type,type);
    if (type==='connection') assert.equal(page.events[0].state,'offline');
    await transition;
  }
});

test('playbook speech uses its own lane and tactical hooks receive a transition, not the capability receipt', async t=>{
  const body=new FakeBodyAdapter();
  const core=new DaemonCore({ body });
  t.after(()=>core.close());
  await core.call('connect',{ profile:'local' });
  let rev=1;
  body.tacticalFrame=()=>({ epoch:core.epoch,dimension:body.dimension(),rev });
  const transitions=[], lanes=[];
  core.ownerChat.canNarrate=()=>false;
  core.ownerChat.canSpeak=opts=>{ lanes.push(opts); return !opts.silent; };
  core.ownerChat.recordSpeech=opts=>lanes.push(opts);
  core.ownerChat.handleObservation=()=>assert.fail('legacy per-RPC observation hook');
  core.ownerChat.handleTacticalTransition=(prev,next)=>transitions.push([prev.rev,next.rev]);
  const execute=body.execute.bind(body);
  body.execute=(...args)=>{ rev++; return execute(...args); };
  const run=silent=>core.call('run_script',{ request_id:'tactical-speech-'+silent,pipeline:{ op:'start',silent,steps:[{
    id:'speak',code:'await mc.observe({what:"state"}); return await mc.say({text:"checkpoint"});',
    expect:{ block:'air',pos:{ x:0,y:64,z:0 } },
  }] } });
  const spoken=await run(false);
  assert.equal(spoken.returned.sent,true);
  const muted=await run(true);
  assert.equal(muted.returned.reason,'silent');
  assert.deepEqual(transitions,[[1,2],[2,3]]);
  assert.deepEqual(lanes,[{ lane:'playbook',silent:false },{ lane:'playbook' },{ lane:'playbook',silent:true }]);
});

test('a tactical transition hook failure is logged without masking the RPC receipt', async t=>{
  const { body,core }=await createM3CTestCore(t);
  let rev=1;
  body.tacticalFrame=()=>({ epoch:core.epoch,dimension:body.dimension(),rev });
  body.execute=()=>{ rev++; return { health:20 }; };
  const hookError=new Error('tactical hook failed');
  core.ownerChat.handleTacticalTransition=()=>{ throw hookError; };
  const warn=t.mock.method(console,'warn',()=>{});

  const receipt=await core.call('run_script',{ request_id:'tactical-warning',code:'return await mc.observe({what:"state"});' });
  assert.equal(receipt.state,'ok');
  assert.deepEqual(receipt.returned,{ health:20,home:null,defensiveEditAllowance:0 });
  assert.deepEqual(warn.mock.calls.map(call=>call.arguments),[['Owner chat tactical transition failed:',hookError]]);
});

test('idle pickup backoff counts only a suppressed check, separately from vital exit backoff', async t=>{
  const body=new FakeBodyAdapter();
  const core=new DaemonCore({ body });
  t.after(()=>core.close());
  await core.call('connect',{ profile:'local' });
  const stack=core.reflex.stack;
  const scope={ dropId:15,epoch:core.epoch,stopGeneration:core.stopLatch.stopGeneration,sectionRev:0,now:100 };
  stack.recordReflexOutcome({ ...scope,targetId:15,ruleId:'idle_pickup',id:'mc.move',
    tier:AUTONOMY_TIERS.IDLE_AUTONOMY,status:'blocked',reason:'no_path' });
  assert.deepEqual(core.metricsSnapshot().smoothness.reflex.backoff_reasons,{});
  assert.equal(stack.isDropBackedOff({ ...scope,dropId:16 }),false);
  assert.equal(stack.isDropBackedOff(scope),true);
  core.metrics.recordBackoffSuppression({ reason:'vital_exit_backoff' });
  assert.deepEqual(core.metricsSnapshot().smoothness.reflex.backoff_reasons,{ idle_pickup_backoff:1,vital_exit_backoff:1 });
});

test('compact terminal reply and first unacknowledged async event retain the same lightweight diagnosis',async t=>{
  const body=new FakeBodyAdapter(),core=new DaemonCore({body,desktopCompact:true});
  t.after(()=>core.close());
  const diagnosis={effects:'confirmed',reason:'food_full',status:'ok',ate:false,retryOn:'food_change'};
  let holdAsync=null;
  body.execute=async()=>{ if (holdAsync) await holdAsync.promise; return diagnosis; };
  await core.call('connect',{profile:'local'});
  const code="await mc.use({ via: 'held' }); return true;";
  const sync=await core.call('run_script',{code,request_id:'sync-light'});
  const evidence=JSON.parse(sync.stderr);
  assert.equal(evidence.reason,'food_full'); assert.equal(evidence.retryOn,'food_change');
  assert.equal(sync.state,'ok'); assert.equal(sync.effects,'confirmed');
  const after=core.events.seq;
  core.syncWaitMs=25;
  holdAsync=Promise.withResolvers();
  const pending=await core.call('run_script',{code,request_id:'async-light'});
  assert.equal(pending.state,'running');
  holdAsync.resolve();
  await core.active.done;
  const [first]=(await core.call('get_events',{after,wait_s:0})).events;
  assert.equal(first.acked,undefined); assert.equal(first.stderr,sync.stderr);
  assert.deepEqual(first.truncated,sync.truncated); assert.equal(first.job_id,pending.job_id);
});

test('handover measures free-body time only; neither recovery, a background lease nor stop contributes',async t=>{
  let now=100,task,dispatch;
  t.mock.method(performance,'now',()=>now);
  const runner={start(_code,rpc){
    task=Promise.withResolvers(); dispatch=rpc;
    return {done:task.promise,stop:()=>task.resolve({state:'stopped',effects:'confirmed'})};
  }};
  const core=new DaemonCore({body:new FakeBodyAdapter(),runner,syncWaitMs:5});
  t.after(()=>core.close()); await core.call('connect',{profile:'local'});
  const start=request_id=>core.call('run_script',{code:'stage',request_id});
  const finish=async()=>{const done=core.active.done; task.resolve({state:'ok',effects:'confirmed'});await done;};
  const stats=()=>core.metricsSnapshot().smoothness;
  const first=await start('one'); assert.equal(first.state,'running');
  now+=13; await dispatch('mc.observe',{what:'state'}); now+=40; await dispatch('mc.observe',{what:'state'});
  assert.equal(stats().body_timeline.lease_to_first_rpc_ms.calls,1);
  assert.equal(stats().body_timeline.lease_to_first_rpc_ms.avg_ms,13);
  const queuedBusy=await start('busy');
  assert.equal(queuedBusy.state,'queued');
  assert.equal(queuedBusy.queue_pos,1);
  await core.call('stop',{job_id:queuedBusy.job_id});
  assert.equal(stats().handover_gap_ms.calls,0);
  now+=1000; await finish(); now+=5;
  await start('one'); await core.call('status',{job_id:first.job_id});
  assert.equal(stats().receipt_outcomes.recovery_lookups,2);
  assert.equal(stats().handover_gap_ms.calls,0);
  now+=12; await start('two'); await finish();
  assert.equal(stats().handover_gap_ms.avg_ms,17);
  await core.call('stop'); now+=800; await start('three'); await finish();
  assert.equal(stats().handover_gap_ms.calls,1);
  const states=stats().body_timeline.state_counts;
  // 2-axis StopLatch: an explicit job after tool_stop resumes autonomy & future handover tracking.
  assert.equal(core.stopLatch.halted,false);
  assert.deepEqual([states.no_intent,states.planning,states.handover,states.stopped],[1,3,3,1]);
  now+=23; await start('four'); await finish();
  assert.equal(stats().handover_gap_ms.calls,2);
  assert.equal(stats().body_timeline.lease_to_first_input_ms.calls,0);
  assert.equal(stats().body_timeline.stall_with_move_intent_ms.calls,0);
  core.recordPhase('lease_to_first_input_ms',29); core.recordPhase('stall_with_move_intent_ms',32);
  core.recordBodyState('entity_wait');
  assert.equal(stats().body_timeline.lease_to_first_input_ms.avg_ms,29);
  assert.equal(stats().body_timeline.stall_with_move_intent_ms.avg_ms,32);
  assert.equal(stats().body_timeline.state_counts.entity_wait,1);
});

test('stop, tickets and truncation stay visible in first async delivery and synchronous recovery',async t=>{
  let task,result;
  const runner={start(){
    task=Promise.withResolvers();
    return {done:task.promise,stop:()=>task.resolve({...result,state:'stopped'})};
  }};
  const core=new DaemonCore({body:new FakeBodyAdapter(),runner,desktopCompact:true,syncWaitMs:5});
  t.after(()=>core.close()); await core.call('connect',{profile:'local'});
  for (const mode of ['ticket','truncated','stop']) {
    const args={request_id:mode,code:'stage'}, after=core.events.seq;
    result={state:'ok',effects:'confirmed',returned:'r'.repeat(800),
      stderr:JSON.stringify(mode==='ticket'?{ticket_id:'f-1',loaded:2}:{id:'mc.use',status:'blocked',reason:'region'}),
      truncated:{stderr_chars:mode==='truncated'?9:0}};
    const first=await core.call('run_script',args), done=core.active.done;
    assert.equal(first.state,'running');
    if (mode==='stop') await core.call('stop'); else task.resolve(result);
    await done;
    const [event]=(await core.call('get_events',{after,wait_s:0})).events;
    const recovered=await core.call('run_script',args);
    assert.equal(event.acked,undefined);
    for (const receipt of [event,recovered]) {
      assert.equal(receipt.state,mode==='stop'?'stopped':'ok');
      assert.equal(receipt.stderr,result.stderr); assert.equal(receipt.returned,result.returned);
      assert.deepEqual(receipt.truncated,result.truncated);
    }
  }
});

test('a terminal receipt issued during pending body cleanup does not start the handover clock',async t=>{
  let now=300;
  t.mock.method(performance,'now',()=>now);
  const body=new FakeBodyAdapter(),controls=Promise.withResolvers(),task=Promise.withResolvers();
  body.stopControls=()=>controls.promise;
  const core=new DaemonCore({body,runner:{start:()=>({done:task.promise,stop(){}})}});
  t.after(()=>{controls.resolve(true);return core.close();});
  await core.call('connect',{profile:'local'});
  const first=core.call('run_script',{code:'stage',request_id:'concurrent-cleanup'});
  const cleanup=core.arbiter.revoke(core.active.lease);
  task.resolve({state:'ok',effects:'confirmed'});
  assert.equal((await first).state,'ok');
  now+=200;
  await assert.rejects(core.call('run_script',{code:'next',request_id:'busy-cleanup'}),{code:E.BODY_BUSY});
  assert.equal(core.metricsSnapshot().smoothness.handover_gap_ms.calls,0);
  controls.resolve(true); await cleanup;
  now+=9;
  await core.call('run_script',{code:'next',request_id:'after-cleanup'});
  const gap=core.metricsSnapshot().smoothness.handover_gap_ms;
  assert.equal(gap.calls,1); assert.equal(gap.avg_ms,9);
});

test('replay cursors survive priority eviction, folding and canceled long polls',async()=>{
  const log=new EventLog({ capacity:3,clock:()=>42 });
  const first=log.append('query',{text:'hello'}); log.append('low_health',{text:'hurt'},{noise:true,foldKey:'low'});
  const page=await log.waitForEvents({after:0}); assert.deepEqual(page,log.read());
  log.append('low_health',{text:'hurt'},{noise:true,foldKey:'low'});
  assert.match(log.read(2).events[0].summary,/\(x2\)/);
  log.append('death'); log.append('job_finished',{job_id:'a'});
  const replay=log.read(0); assert.equal(replay.events[0].event_id,first.event_id); assert.equal(replay.gap,true);
  assert.equal(replay.dropped,1); assert.equal(replay.events.at(-1).seq,replay.next_cursor);
  assert.deepEqual(replay,log.read(0)); assert.equal(log.read(0,1).gap,false);
  const c=new AbortController(), wait=log.waitForEvents({after:log.seq,signal:c.signal});
  c.abort(); await assert.rejects(wait,{code:'INTERRUPTED'}); assert.equal(log.waiters.size,0);
  const waiting=log.waitForEvents({after:log.seq}); log.append('query',{text:'new'});
  assert.equal((await waiting).events[0].text,'new'); assert.equal(log.waiters.size,0);
  const full=new EventLog();
  for(let i=0;i<=LIMITS.EVENT_LOG_CAPACITY;i++) full.append('query',{i});
  assert.equal(full.read(0,200).events.length,200); assert.equal(full.read().gap,true);
});
test('six-shard delta requires confirmed baseRev, compacts unchanged, and forceFull restores original',()=>{
  const tracker=new RuntimeStateTracker(),state={ position:{x:1,z:2},vitals:{health:20},effects:[],
    inventory:Object.fromEntries(Array.from({length:36},(_,n)=>['material_'+n,n])),nearby:['<player>'],active_job:null };
  const full=tracker.render(state);
  const unconfirmed=tracker.render({...state,position:{z:2,x:1}});
  assert.equal(unconfirmed,full);
  const delta=tracker.render({...state,position:{z:2,x:1}},{baseRev:1});
  assert.ok(Buffer.byteLength(delta)<Buffer.byteLength(full)/5);
  assert.match(delta,/^<runtime_state[^>]*rev="1" base_rev="1"\/>$/);
  assert.match(full,/&lt;player&gt;/); assert.equal(tracker.render(state,{forceFull:true}),full);
  const change=tracker.render({...state,vitals:{health:3}},{baseRev:1});
  assert.match(change,/<vitals>/); assert.doesNotMatch(change,/<inventory>/);
  assert.doesNotMatch(change,/<unchanged/);
  assert.match(tracker.render(state,{offline:true}),/offline="true" stale="true"/);
});
test('25s receipt boundary: both timer orderings reference one immutable terminal event',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const edge of ['inside','outside']) {
    const task=Promise.withResolvers(),runner={ start:()=>({done:task.promise,stop(){}}) };
    const body=new FakeBodyAdapter(),d=new DaemonCore({body,runner}); await d.call('connect',{profile:'local'});
    const input={code:'return 1',request_id:'batch'};
    const call=d.call('run_script',input),retry=d.call('run_script',input);
    await assert.rejects(d.call('run_script',{...input,code:'return 2'}),{code:'REQUEST_CONFLICT'});
    t.mock.timers.tick(edge==='inside'?24999:25000);
    if(edge==='outside') {
      assert.equal((await call).state,'running');
      assert.deepEqual(Object.keys(await call).sort(),['job_id','runtime_state','state']);
    }
    task.resolve({state:'ok',effects:'confirmed',returned:1});
    const receipt=await d.active.done, first=await call;
    assert.equal((await retry).job_id,receipt.job_id);
    if(edge==='inside') assert.equal(first.final_event_seq,receipt.final_event_seq);
    const events=d.events.read().events.filter(e=>e.type==='job_finished');
    assert.equal(events.length,1); assert.equal(events[0].final_event_seq,receipt.final_event_seq);
    assert.deepEqual(await d.call('status',{job_id:receipt.job_id}),receipt);
    assert.equal((await d.call('run_script',input)).final_event_seq,receipt.final_event_seq);
    await d.close();
  }
});
test('an owner query before submission defers start cleanly; inside the 25s window returns the receipt wait, not the body',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for (const arrival of ['backlog','in-window']) {
    const body=new FakeBodyAdapter();
    let task=Promise.withResolvers();
    let runnerStarts=0;
    let softYields=0;
    let hardStops=0;
    const core=new DaemonCore({body,owners:new OwnerRegistry({owners:['Alex']}),
      runner:{start:()=>{ runnerStarts++; return {
        done:task.promise,
        softYield:()=>{ softYields++; task.resolve({state:'stopped',effects:'confirmed'}); return task.promise; },
        stop:()=>{ hardStops++; task.resolve({state:'stopped',effects:'confirmed'}); return task.promise; },
      }; }}});
    t.after(async()=>{ task.resolve({state:'ok',effects:'confirmed'}); await core.close(); });
    await core.call('connect',{profile:'local'});
    const directive='去帮我挖点铁矿';
    const query=()=>body.playerChat('Alex',directive);
    const args={code:'dig',request_id:'dig'};
    if (arrival==='backlog') {
      body.playerChat('Alex','挖到哪了？');
      const factual=core.events.read().events.find(e=>e.type==='query');
      assert.equal(factual.local_answered,true);
      assert.equal(factual.local_acked,true);
      const noDefer=core.call('run_script',{ code:'dig',request_id:'answered' });
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(runnerStarts,1,'locally resolved fact must not wait for an MCP acknowledgment');
      task.resolve({state:'ok',effects:'confirmed'});
      assert.equal((await noDefer).owner_query_pending,undefined);
      assert.equal((await core.call('get_events',{after:0,wait_s:0})).events.find(e=>e.seq===factual.seq).local_answered,true);
      runnerStarts=0;
      task=Promise.withResolvers();
      query();
      const seq=core.events.seq;
      const deferred=await core.call('run_script',args);
      assert.equal(deferred.state,'deferred');
      assert.equal(deferred.reason,'owner_query_pending');
      assert.equal(deferred.owner_query_pending,seq);
      assert.equal(deferred.pending_queries.length,1);
      assert.equal(deferred.pending_queries[0].seq,seq);
      assert.equal(deferred.pending_queries[0].name,'Alex');
      assert.equal(deferred.pending_queries[0].text,directive);
      assert.equal(deferred.pending_queries[0].local_acked,false);
      assert.match(deferred.runtime_state,/<runtime_state/);
      assert.doesNotMatch(deferred.runtime_state,/owner_query_pending|挖到哪了/);
      assert.equal(runnerStarts,0);
      assert.equal(core.active ?? null,null);
      assert.equal(core.arbiter.lease,null);

      // Once acknowledged via processed_after, retrying with the same request_id starts cleanly!
      const started=core.call('run_script',{...args,processed_after:seq});
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(runnerStarts,1);
      task.resolve({state:'ok',effects:'confirmed'});
      const terminal=await started;
      assert.equal(terminal.state,'ok');
      assert.equal('owner_query_pending' in terminal,false);
      continue;
    }

    const call=core.call('run_script',args), job=core.active;
    await new Promise(resolve=>setImmediate(resolve));
    body.playerChat('Guest','停工！');
    t.mock.timers.tick(24999);
    let returned=false; call.then(()=>{ returned=true; });
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(returned,false);
    assert.equal(softYields,0);
    assert.equal(hardStops,0);
    query();
    const seq=core.events.seq, r=await call;
    assert.equal(r.state,'running');
    assert.equal(r.job_id,job.id);
    assert.equal(r.owner_query_pending,seq);
    assert.equal(r.pending_queries.length,1);
    assert.equal(r.pending_queries[0].seq,seq);
    assert.equal(r.pending_queries[0].name,'Alex');
    assert.equal(r.pending_queries[0].text,directive);
    assert.equal(typeof r.pending_queries[0].local_acked,'boolean');
    assert.match(r.runtime_state,/<runtime_state/);
    assert.doesNotMatch(r.runtime_state,/owner_query_pending|挖到哪了/);
    assert.equal(softYields,1,'directive query must trigger softYield cleanly');
    assert.equal(hardStops,0,'directive query must not trigger hard stop');
    assert.equal(core.stopLatch.halted,false,'directive soft-yield must not set StopLatch');
    assert.equal(core.events.queryListeners.size,0);

    const terminal=await core.call('run_script',{...args,processed_after:seq});
    assert.equal(terminal.job_id,job.id); assert.equal(terminal.state,'stopped'); assert.equal(terminal.effects,'confirmed');
    assert.equal('owner_query_pending' in terminal,false);
    assert.deepEqual(core.events.read(seq).events.map(e=>e.type),['job_finished']);
    const {jobs_total,sync_completed,async_overflow}=core.metricsSnapshot().smoothness.scripts;
    assert.deepEqual([jobs_total,sync_completed,async_overflow],[1,0,1]);
  }
});

test('a query at completion decorates only the terminal reply, including request_id recovery',async t=>{
  const task=Promise.withResolvers(), core=new DaemonCore({body:new FakeBodyAdapter(),
    runner:{start:()=>({done:task.promise,stop(){}})}});
  t.after(()=>core.close()); await core.call('connect',{profile:'local'});
  const args={code:'finish',request_id:'same'}, call=core.call('run_script',args), job=core.active;
  // Publish a query in the same turn as completion, before the receipt waiter resumes.
  job.done.then(()=>core.events.append('query',{text:'先回家'}));
  task.resolve({state:'ok',effects:'confirmed',returned:42});
  const r=await call, seq=core.events.seq;
  assert.equal(r.state,'ok'); assert.equal(r.owner_query_pending,seq);
  assert.equal(r.final_event_seq,seq-1);
  assert.equal((await core.call('run_script',args)).owner_query_pending,seq);
  const acknowledged=await core.call('run_script',{...args,processed_after:seq});
  assert.equal(acknowledged.final_event_seq,r.final_event_seq);
  assert.equal('owner_query_pending' in acknowledged,false);
  await assert.rejects(core.call('run_script',{...args,code:'different',processed_after:seq}),{code:'REQUEST_CONFLICT'});
  const [finished,query]=core.events.read(r.final_event_seq-1).events;
  assert.equal(finished.type,'job_finished'); assert.equal(query.type,'query');
  assert.equal('owner_query_pending' in finished,false);
  assert.equal('owner_query_pending' in core.status(job.id),false);
  assert.equal(core.events.queryListeners.size,0);
});

test('eviction during a wake neither returns a stale hint nor restarts the 25s window',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const task=Promise.withResolvers(), events=new EventLog({capacity:1});
  const core=new DaemonCore({eventLog:events,body:new FakeBodyAdapter(),
    runner:{start:()=>({done:task.promise,stop:()=>task.resolve({state:'stopped'})})}});
  t.after(async()=>{ task.resolve({state:'ok'}); await core.close(); });
  await core.call('connect',{profile:'local'});
  let receipt;
  const call=core.call('run_script',{code:'dig',request_id:'race'}).then(r=>{ receipt=r; });
  await new Promise(resolve=>setImmediate(resolve));
  t.mock.timers.tick(24000);
  events.append('query',{text:'先回家'}); events.append('death');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(receipt,undefined);
  t.mock.timers.tick(1000); await call;
  assert.equal(receipt.state,'running'); assert.equal('owner_query_pending' in receipt,false);
  assert.equal(events.queryListeners.size,0);
});

test('only an explicit in-range cursor acknowledges retained queries for this attachment',async t=>{
  const events=new EventLog({capacity:3}), core=new DaemonCore({eventLog:events,body:new FakeBodyAdapter(),
    runner:{start:()=>({done:Promise.resolve({state:'ok',effects:'confirmed'}),stop(){}})}});
  t.after(()=>core.close()); await core.call('connect',{profile:'local'});
  const args={request_id:'cached',code:'finish'}, run=(extra={},client='local')=>core.call('run_script',{...args,...extra},{client});
  const page=(after,limit,client='local')=>core.call('get_events',{after,limit,wait_s:0},{client});
  await run();
  events.append('query',{text:'先回家'}); for (let i=0;i<3;i++) events.append('notice');
  assert.equal('owner_query_pending' in await run(),false); // evicted
  const first=events.append('query',{text:'先回家'}), second=events.append('query',{text:'去帮我挖点铁矿'});
  const gap=await page(0,2);
  assert.equal(gap.gap,true); assert.equal(gap.next_cursor,first.seq);
  assert.equal((await run()).owner_query_pending,first.seq); // page delivery is not a cursor acknowledgment
  assert.equal((await page(second.seq+1,3)).gap,true);
  await page(second.seq,1,'other');
  assert.equal((await run({processed_after:second.seq+1})).owner_query_pending,first.seq);
  await page(first.seq,1); await page(0,1);
  assert.equal((await run({processed_after:0})).owner_query_pending,second.seq);
  core.detach('local');
  assert.equal('owner_query_pending' in await run({},'other'),false);
  assert.equal((await run()).owner_query_pending,first.seq); // same client label after detach starts clean
});
test('stop fences writes immediately; no handoff unless both bottom controls and in-flight work settle',async()=>{
  const b=new FakeBodyAdapter(); b.connect('local',1);
  const a=new ActionArbiter(b,{cleanupMs:60}),lease=a.acquire('a',1),work=Promise.withResolvers();
  const active=a.execute(lease,true,()=>work.promise); await Promise.resolve();
  const stopped=a.revoke(lease); await assert.rejects(a.execute(lease,true,()=>assert.fail()),{code:'INTERRUPTED'});
  assert.throws(()=>a.acquire('b',1),{code:'BODY_BUSY'}); work.resolve(); await Promise.all([active,stopped]);
  const second=a.acquire('b',1); b.stopControls=()=>false;
  await assert.rejects(a.revoke(second),{code:'BODY_DIRTY'}); assert.throws(()=>a.acquire('c',1),{code:'BODY_DIRTY'});
});
test('a hanging body callback times out into quarantine; new login is required',async t=>{
  const b=new FakeBodyAdapter(), began=Promise.withResolvers(), blocked=Promise.withResolvers();
  b.execute=()=>{ began.resolve(); return blocked.promise; };
  const d=new DaemonCore({body:b,cleanupMs:25,syncWaitMs:1});
  t.after(async()=>{ blocked.resolve(); await d.close(); });
  await d.call('connect',{profile:'local'});
  const {job_id}=await d.call('run_script',{code:'await mc.dig({pos:{x:1,y:64,z:0}})',request_id:'a'});
  const done=d.active.done;
  await Promise.race([began.promise,done.then(r=>{throw Error(JSON.stringify(r));})]);
  assert.equal((await d.call('stop',{job_id})).state,'stopping');
  const r=await done; assert.equal(r.state,'error'); assert.equal(r.error.code,'BODY_DIRTY'); assert.equal(r.effects,'unknown');
  await assert.rejects(d.call('run_script',{code:'return 1',request_id:'b'}),{code:'BODY_DIRTY'});
  blocked.resolve(); await d.call('disconnect'); await d.call('connect',{profile:'local'});
  assert.equal(d.status().body_dirty,false);
});
test('phase gating, single login, chat idempotency and explicit profile binding',async t=>{
  const spawn=Promise.withResolvers(),b=new FakeBodyAdapter(); b.waitForSpawn=()=>spawn.promise;
  const d=new DaemonCore({body:b}); t.after(()=>d.close());
  await assert.rejects(d.call('connect',{profile:'example.net:25565'}),{code:'BAD_ARGUMENT'});
  const a=d.call('connect',{profile:'local'}), retry=d.call('connect',{profile:'local'});
  assert.equal(d.status().state,'connecting'); await Promise.resolve(); await Promise.resolve();
  assert.equal(d.status().state,'spawning');
  await assert.rejects(d.call('say',{text:'hey',request_id:'r'}),{code:'NOT_CONNECTED'});
  spawn.resolve(); await Promise.all([a,retry]); assert.equal(b.logins,1);
  await Promise.all([1,2].map(()=>d.call('say',{text:'hey',request_id:'r'})));
  await assert.rejects(d.call('say',{text:'changed',request_id:'r'}),{code:'REQUEST_CONFLICT'});
  await assert.rejects(d.call('say',{text:'/give',request_id:'bad'}),{code:'POLICY_DENIED'});
  assert.deepEqual(b.chatLines,['hey']);
});
test('reflexes use the body lease; emergency stop prevents idle work from resuming',async t=>{
  const body=new FakeBodyAdapter(),core=new DaemonCore({body}); body.hasActiveHazard=h=>h==='lava'; t.after(()=>core.close());
  await core.call('connect',{profile:'local'});
  const move=(x,extra={})=>({id:'mc.move',args:{to:{x,y:64,z:0},range:0,route:'safe'},...extra}), epoch=core.epoch;
  await core.runReflex({epoch,stopGeneration:core.stopLatch.stopGeneration,survival:move(1),idle:move(2)});
  assert.equal(Math.floor(body.pos.x),1);
  await core.call('stop');
  await core.runReflex({epoch,stopGeneration:core.stopLatch.stopGeneration,idle:move(3)});
  assert.equal(Math.floor(body.pos.x),1);
  await core.runReflex({epoch,stopGeneration:core.stopLatch.stopGeneration,survival:move(4,{hazard:'lava'})});
  assert.equal(Math.floor(body.pos.x),4);
  body.emit('lifecycle',{epoch,type:'death'});
  await core.runReflex({epoch,stopGeneration:core.stopLatch.stopGeneration,survival:move(5,{hazard:'lava'})});
  assert.equal(Math.floor(body.pos.x),4);
  assert.equal(core.state,'spawning'); assert.notEqual(core.epoch,epoch);
});
test('loopback HTTP: fresh mutual challenge, one-use proof, exclusive bind and origin checks',async t=>{
  const core=new DaemonCore(),secret=randomBytes(32),server=new PrivateHttpServer({core,secret,port:0});
  await server.listen(); t.after(async()=>{await server.close();await core.close();});
  assert.throws(()=>new PrivateHttpServer({core,secret,host:'0.0.0.0'}),/loopback/);
  const conflict=new PrivateHttpServer({core,secret,port:server.port});
  await assert.rejects(conflict.listen(),{code:'EADDRINUSE'});
  const post=(path,data,headers={})=>fetch('http://127.0.0.1:'+server.port+path,{method:'POST',
    headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(data)});
  const data={protocol_version:PROTOCOL_VERSION,api_version:API_VERSION,client_nonce:randomBytes(32).toString('hex')};
  assert.equal((await post('/challenge',data,{Origin:'https://outside.invalid'})).status,403);
  assert.equal((await post('/call',{name:'status'})).status,403);
  const a=await (await post('/challenge',data)).json(),b=await(await post('/challenge',data)).json();
  assert.notEqual(a.server_nonce,b.server_nonce);
  const proof=role=>createHmac('sha256',secret).update([role,data.client_nonce,a.server_nonce,PROTOCOL_VERSION,API_VERSION].join(':')).digest('hex');
  assert.equal(a.proof,proof('server'));
  const auth={...data,server_nonce:a.server_nonce,proof:proof('client')};
  assert.equal((await post('/attach',auth)).status,200); assert.equal((await post('/attach',auth)).status,403);
});

test('death revokes a background lease; a dimension change waits for both stop and spawn',async t=>{
  const body=new FakeBodyAdapter(), core=new DaemonCore({body}); t.after(()=>core.close());
  await core.call('connect',{profile:'local'});
  const started=Promise.withResolvers(), clean=Promise.withResolvers(), spawn=Promise.withResolvers();
  body.execute=(_id,_args,ctx)=>new Promise((_,reject)=>{
    ctx.signal.addEventListener('abort',()=>reject(new Error('revoked')),{once:true}); started.resolve();
  });
  body.stopControls=()=>clean.promise;
  body.waitForSpawn=()=>spawn.promise;
  const reflex=core.runReflex({epoch:core.epoch,stopGeneration:core.stopLatch.stopGeneration,idle:{id:'mc.move',args:{to:{x:0,y:64,z:0}}}});
  const revoked=assert.rejects(reflex,/revoked/);
  await started.promise; const lease=core.arbiter.lease;
  body.emit('lifecycle',{epoch:core.epoch,type:'death'});
  assert.equal(lease.signal.aborted,true); assert.equal(core.state,'spawning');
  body.emit('lifecycle',{epoch:core.epoch,type:'dimension'});
  spawn.resolve(); await new Promise(r=>setImmediate(r));
  assert.equal(core.state,'spawning');
  clean.resolve(true); await revoked; await new Promise(r=>setImmediate(r));
  assert.equal(core.arbiter.lease,null); assert.equal(core.state,'ready');
  body.emit('lifecycle',{epoch:core.epoch,type:'death'}); await new Promise(r=>setImmediate(r));
  assert.equal(core.state,'spawning');
  const second=Promise.withResolvers(); body.waitForSpawn=()=>second.promise;
  body.emit('lifecycle',{epoch:core.epoch,type:'respawn'});
  await new Promise(r=>setImmediate(r)); assert.equal(core.state,'spawning');
  second.resolve(); await new Promise(r=>setImmediate(r)); assert.equal(core.state,'ready');
});

test('owner routing reads the active registry; runtime rounding does not quantize physics',async t=>{
  const body=new FakeBodyAdapter({position:{x:-1.2341,y:64.0001,z:.5678}}),core=new DaemonCore({body});
  t.after(()=>core.close()); await core.call('connect',{profile:'local'});
  core.owners=new OwnerRegistry({owners:['Alice']});
  body.playerChat('Alice','hello'); assert.equal(core.events.read().events.at(-1).type,'query');
  const snapshot=body.snapshot.bind(body);
  body.snapshot=()=>({...snapshot(),yaw:1.234,pitch:-.456});
  const full=core.runtime('rounded');
  assert.match(full,/"pitch":-0.5/); assert.match(full,/"yaw":1.2/);
  assert.match(full,/"pos":\{"x":-1.23,"y":64,"z":0.57\}/);
  body.pos.x+=.0001;
  assert.doesNotMatch(core.runtime('rounded',{baseRev:1}),/<position>/);
  assert.match(core.runtime('rounded'),/<position>/);
  assert.notEqual(body.snapshot().pos.x,-1.23);
});

test('folds leave no gap; only capacity evictions in the covered interval count',()=>{
  const log=new EventLog({capacity:7,clock:()=>1});
  log.append('weather',{},{noise:true,foldKey:'sky'});
  for (const type of ['query','death','job_finished'])
    for (let i=0;i<2;i++) log.append(type,{i},{foldKey:'sky'});
  log.append('weather',{},{noise:true,foldKey:'sky'});
  assert.deepEqual(log.read().events.map(e=>e.type),['query','query','death','death','job_finished','job_finished','weather']);
  assert.equal(log.folded,1); assert.equal(log.dropped,0); assert.equal(log.read().gap,false);
  log.append('query'); // Evicts only the current weather summary (#8), never the folded #1.
  assert.deepEqual(log.evictedRanges,[[8,8]]);
  assert.equal(log.read(0,6).gap,false); assert.equal(log.read(7).gap,true); assert.equal(log.read(8).gap,false);
});

test('nearby projection prioritizes threats, buckets distance with hysteresis and summarizes the rest',()=>{
  const tracker=new RuntimeStateTracker(), pos={x:0,y:64,z:0};
  const mob=(name,type,x,y,z,extra)=>({name,type,pos:{x,y,z},...extra});
  const zombie=mob('zombie','mob',0,64,-4.9);
  const nearby=[mob('sheep','mob',1,64,1),mob('item','object',0,64,2),mob('item','object',3,64,1),
    mob('Alice','player',-3,65,-3),zombie,mob('tagged','mob',2,64,0,{related:true})];
  const state={position:{pos},nearby};
  const parse=s=>JSON.parse(s.match(/<nearby>(.*?)<\/nearby>/)[1]);
  const full=tracker.render(state);
  assert.deepEqual(parse(full),[
    {name:'tagged',type:'mob',dir:'E',dist:2,related:true},
    {name:'zombie',type:'mob',dir:'N',dist:5},
    {name:'Alice',type:'player',dir:'NW',dy:1,dist:4},{summary:'item×2,sheep×1'}]);
  assert.ok(tracker.lastRenderStats.rawChars>tracker.lastRenderStats.projectedChars);
  zombie.pos.z=-6.4; assert.doesNotMatch(tracker.render(state,{baseRev:1}),/<nearby>/);
  zombie.pos.z=-6.5; assert.equal(parse(tracker.render(state,{baseRev:1}))[1].dist,7);
  zombie.pos.z=6.1; assert.deepEqual(parse(tracker.render(state,{baseRev:2}))[1],{name:'zombie',type:'mob',dir:'S',dist:6});
  assert.deepEqual(parse(tracker.render({...state,nearby:nearby.slice(1,3)})),[{summary:'item×2'}]);
  const crowd=Array.from({length:12},(_,i)=>mob('zombie','mob',i,64,2));
  assert.equal(parse(tracker.render({...state,nearby:crowd})).length,9);
  const mixed=[{id:7,pos:{x:2,y:64,z:0}},{type:'hostile',pos:{x:0,y:64,z:-3}},{pos:{x:1,y:64,z:1}}];
  const mixedParsed=parse(tracker.render({...state,nearby:mixed}));
  assert.equal(mixedParsed[0].name,'hostile');
  assert.match(mixedParsed[1].summary,/other×2/);
});

test('state revisions diff from the acknowledged snapshot and recover across expiry, gaps and epoch changes',()=>{
  const t=new RuntimeStateTracker(), inventory=Object.fromEntries(Array.from({length:30},(_,i)=>['material_'+i,4]));
  const state={inventory,effects:Array.from({length:10},(_,id)=>({id,amplifier:2,duration:350}))};
  const first=t.render(state); assert.match(first,/rev="1"/); assert.equal(t.lastRenderStats.fullReason,'initial');
  state.effects[0].duration=349;
  assert.doesNotMatch(t.render(state,{baseRev:1}),/<effects>/);
  assert.match(t.render(state),/<effects>/);
  assert.equal(t.lastRenderStats.fullReason,'unconfirmed_baseline');
  delete inventory.material_1; inventory.material_2=6; state.effects[0].duration=95;
  const changed=t.render(state,{baseRev:1}); assert.match(changed,/rev="2" base_rev="1"/);
  assert.match(changed,/<inventory>\{"\$d":\{"material_1":"-4\(0\)","material_2":"\+2\(6\)"\}\}<\/inventory>/);
  assert.match(changed,/<effects>\{"\$d":/);
  assert.equal(t.render(state,{baseRev:1}),changed);
  assert.equal(t.render(state,{baseRev:0}),t.render(state,{forceFull:true})); assert.equal(t.lastRenderStats.fullReason,'force_full');
  for(let i=0;i<16;i++) t.render({...state,active_job:i});
  assert.match(t.render(state,{baseRev:1}),/<inventory>\{"material_0":/); assert.equal(t.lastRenderStats.fullReason,'unknown_baseline');
  t.render(state,{gap:true}); assert.equal(t.lastRenderStats.fullReason,'gap');
  t.render(state,{epoch:2}); assert.equal(t.lastRenderStats.fullReason,'epoch');
  t.render(state,{epoch:2,offline:true}); assert.equal(t.lastRenderStats.fullReason,'offline_change');
});

test('terminal ack is an exact per-instance copy; owner queries on both sides stay replayable',async t=>{
  const body=new FakeBodyAdapter(),core=new DaemonCore({body,owners:new OwnerRegistry({owners:['Alex']})});
  t.after(()=>core.close()); await core.call('connect',{profile:'local'});
  const after=core.events.seq; body.playerChat('Alex','before');
  const [before]=(await core.call('get_events',{after,wait_s:0})).events;
  const r=await core.call('run_script',{code:"return 'proof'.repeat(100)",request_id:'ack',processed_after:before.seq});
  const {job_id,final_event_seq}=r; assert.equal(r.daemon_instance_id,core.instanceId);
  body.playerChat('Alex','after');
  const read=opts=>core.call('get_events',{after,wait_s:0,...opts});
  const prior=await read({ack_job_id:job_id,ack_final_seq:final_event_seq+1});
  assert.equal(prior.events[1].returned,r.returned);
  const ack=await read({ack_job_id:job_id,ack_final_seq:final_event_seq,state_rev:1});
  assert.deepEqual(ack.events.map(e=>e.text??e.acked),['before',true,'after']);
  const full=prior.events[1], {type,seq,event_id,at,daemon_instance_id,state,effects}=full;
  assert.deepEqual(ack.events[1],{type,seq,event_id,at,daemon_instance_id,job_id,final_event_seq,state,effects,acked:true});
  assert.deepEqual((await read({})).events[1],full);
  const foreign=core.events.append('job_finished',{job_id,daemon_instance_id:'prior',returned:'original'});
  assert.equal((await read({ack_job_id:job_id,ack_final_seq:foreign.seq})).events.at(-1).returned,'original');
  for (const args of [{state_rev:-1},{ack_final_seq:0},{ack_job_id:''}]) await assert.rejects(read(args),{code:'BAD_ARGUMENT'});
});

test('stop during reflex preemption fences old observations; only a fresh non-destructive escape runs',async t=>{
  const body=new FakeBodyAdapter(), core=new DaemonCore({body}); body.hasActiveHazard=h=>h==='lava'; t.after(()=>core.close());
  await core.call('connect',{profile:'local'});
  const epoch=core.epoch, generation=core.reflex.stopGeneration;
  const clean=Promise.withResolvers(), revoking=Promise.withResolvers(), calls=[];
  body.stopControls=()=>{revoking.resolve();return clean.promise;};
  body.execute=id=>{calls.push(id);return {effects:'confirmed'};};
  core.arbiter.acquire('idle',epoch).priority='idle';
  const survival={id:'mc.move',hazard:'lava',args:{to:{x:2,y:64,z:0},route:'safe'}};
  const old=core.runReflex({epoch,stopGeneration:generation,survival});
  await revoking.promise; const stop=core.call('stop'); clean.resolve(true); await Promise.all([stop,old]);
  assert.deepEqual(calls,[]); assert.equal(core.arbiter.lease,null);
  await core.runReflex({epoch,survival,stopGeneration:generation});
  for (const intent of [{...survival,hazard:'hungry'},{...survival,id:'mc.dig'},{...survival,id:'mc.move',args:{route:'wilderness',to:{x:2,y:64,z:0}}}])
    await core.runReflex({epoch,survival:intent});
  await core.runReflex({epoch,idle:survival}); assert.deepEqual(calls,[]);
  await core.runReflex({epoch,survival,stopGeneration:core.reflex.stopGeneration});
  assert.deepEqual(calls,['mc.move']);
});

test('pose deadband anchors to published pose, catches slow drift, and never swallows critical changes',()=>{
  const t=new RuntimeStateTracker();
  const base={
    position:{dimension:'overworld',pos:{x:0,y:64.2,z:0},yaw:0,pitch:0},
    vitals:{health:20,food:20},inventory:{oak_log:1},effects:[],nearby:[],active_job:null,
  };
  assert.match(t.render(base),/rev="1"/);
  // Jitter < 0.6 and yaw/pitch drift < 15 deg within same floor(y) and dimension are skipped.
  const jitter1={...base,position:{dimension:'overworld',pos:{x:0.25,y:64.9,z:0.25},yaw:0.15,pitch:0.1}};
  assert.match(t.render(jitter1,{baseRev:1}),/^<runtime_state[^>]*rev="1" base_rev="1"\/>$/);
  const jitter2={...base,position:{dimension:'overworld',pos:{x:0.45,y:64.05,z:0},yaw:0.25,pitch:-0.2}};
  assert.match(t.render(jitter2,{baseRev:1}),/^<runtime_state[^>]*rev="1" base_rev="1"\/>$/);

  // Slow drift accumulating >= 0.6 blocks relative to last PUBLISHED pose (x=0) triggers update even if step from last sample (0.45) was 0.2!
  const crossed={...base,position:{dimension:'overworld',pos:{x:0.65,y:64.1,z:0},yaw:0.2,pitch:0}};
  const d1=t.render(crossed,{baseRev:1});
  assert.match(d1,/rev="2" base_rev="1">.*<position>/);

  // Wrap-around near +/-PI stays inside deadband; >= 15 deg yaw change triggers.
  const yawWrapBase={...crossed,position:{...crossed.position,yaw:3.13}};
  assert.match(t.render(yawWrapBase,{baseRev:2}),/<position>/); // rev 3
  const yawWrapSmall={...crossed,position:{...crossed.position,yaw:-3.13}};
  assert.doesNotMatch(t.render(yawWrapSmall,{baseRev:3}),/<position>/);

  // Never swallow floor(y) change, dimension change, vitals drop, or hostile nearby!
  assert.match(t.render({...yawWrapBase,position:{...yawWrapBase.position,pos:{x:0.65,y:63.99,z:0}}},{baseRev:3}),/<position>/); // rev 4
  assert.match(t.render({...yawWrapBase,position:{...yawWrapBase.position,dimension:'the_nether',pos:{x:0.65,y:63.99,z:0}}},{baseRev:4}),/<position>/); // rev 5
  assert.match(t.render({...yawWrapBase,position:{...yawWrapBase.position,dimension:'the_nether',pos:{x:0.65,y:63.99,z:0}},vitals:{health:14,food:20}},{baseRev:5}),/<vitals>/);
  assert.match(t.render({...yawWrapBase,position:{...yawWrapBase.position,dimension:'the_nether',pos:{x:0.65,y:63.99,z:0}},nearby:[{id:9,name:'zombie',type:'mob',pos:{x:2,y:64,z:0}}]},{baseRev:5}),/<nearby>/);
});

test('lean status omits capabilities unless requested; auto-dedup preserves sandwiched queries and requires per-client receipt',async t=>{
  const body=new FakeBodyAdapter(), core=new DaemonCore({body,owners:new OwnerRegistry({owners:['Alex']})});
  t.after(()=>core.close());
  await core.call('connect',{profile:'local'},{client:'c1'});
  const lean=await core.call('status');
  assert.equal('capabilities' in lean,false);
  const withCaps=await core.call('status',{capabilities:true});
  assert.equal(withCaps.capabilities.length,SCRIPT_CAPABILITIES.length);

  const after=core.events.seq;
  body.playerChat('Alex','first');
  const [first]=(await core.call('get_events',{after,wait_s:0},{client:'c1'})).events;
  const receipt=await core.call('run_script',{code:"return 'payload'.repeat(40)",request_id:'c1-sync',processed_after:first.seq},{client:'c1'});
  body.playerChat('Alex','second');

  const deliveryProof=[{
    daemon_instance_id:receipt.daemon_instance_id,
    job_id:receipt.job_id,
    final_event_seq:receipt.final_event_seq,
  }];
  // A different client c2 does NOT get auto-dedup even if it passes deliveryProof.
  const other=await core.call('get_events',{after,wait_s:0},{client:'c2',delivered:deliveryProof});
  assert.equal(other.events[1].returned,receipt.returned);
  assert.equal(other.events[1].acked,undefined);

  // Same client c1 with stdout-confirmed delivery gets compacted job_finished + both intact queries.
  const autoAck=await core.call('get_events',{after,wait_s:0},{client:'c1',delivered:deliveryProof});
  assert.deepEqual(autoAck.events.map(e=>e.text??e.acked),['first',true,'second']);
  assert.equal(autoAck.events[1].returned,undefined);

  // status(job_id) still returns full receipt; detaching c1 clears issuedSyncReceipts so reattach gets full event.
  assert.equal((await core.call('status',{job_id:receipt.job_id})).returned,receipt.returned);
  core.detach('c1');
  const postDetach=await core.call('get_events',{after,wait_s:0},{client:'c1',delivered:deliveryProof});
  assert.equal(postDetach.events[1].returned,receipt.returned);

  // Compacted job_finished retains error_code and body_progress facts when present.
  const errEv=core.events.append('job_finished',{
    daemon_instance_id:core.instanceId,job_id:'err-job',state:'error',effects:'unknown',
    error:{code:'UNCONFIRMED_EFFECT',message:'dropped packet'},body_progress:{confirmedBlocks:4},
  });
  const errAck=await core.call('get_events',{after:errEv.seq-1,wait_s:0,ack_job_id:'err-job',ack_final_seq:errEv.seq},{client:'c1'});
  assert.deepEqual(errAck.events[0],{
    type:'job_finished',seq:errEv.seq,event_id:errEv.event_id,at:errEv.at,
    daemon_instance_id:core.instanceId,job_id:'err-job',final_event_seq:errEv.seq,
    state:'error',effects:'unknown',error_code:'UNCONFIRMED_EFFECT',body_progress:{confirmedBlocks:4},acked:true,
  });
});

test('BodySlot enforces 6-tier priority preemption and nonPreemptible guard',async t=>{
  const body=new FakeBodyAdapter(), a=new ActionArbiter(body);
  body.connect('local',1);
  const cog=a.acquire('job-1',1);
  assert.equal(cog.tier,AUTONOMY_TIERS.COGNITIVE_TASK);
  assert.equal(cog.nonPreemptible,false);
  assert.equal(a.canPreempt(AUTONOMY_TIERS.IDLE_AUTONOMY),false);
  assert.equal(a.canPreempt(AUTONOMY_TIERS.COGNITIVE_TASK),false);
  assert.equal(a.canPreempt(AUTONOMY_TIERS.COMBAT_DEFENSE),true);
  assert.equal(a.canPreempt(AUTONOMY_TIERS.VITAL_ESCAPE),true);
  cog.nonPreemptible=true;
  assert.equal(a.canPreempt(AUTONOMY_TIERS.VITAL_ESCAPE),false);
  a.release(cog);
  assert.equal(a.canPreempt(AUTONOMY_TIERS.IDLE_AUTONOMY),true);

  const core=new DaemonCore({body}); t.after(()=>core.close());
  await core.call('connect',{profile:'local'});
  const epoch=core.epoch, gen=core.stopLatch.stopGeneration;
  const started=Promise.withResolvers(), releaseWork=Promise.withResolvers();
  const executed=[];
  body.execute=(id,args,ctx)=>{
    executed.push(id);
    if (id==='mc.move') {
      started.resolve();
      return new Promise((_,reject)=>ctx.signal.addEventListener('abort',()=>reject(new Error('preempted')),{once:true}));
    }
    return {effects:'confirmed',args};
  };
  const idleRun=core.runReflex({
    epoch,stopGeneration:gen,sampleAt:100,
    tier:AUTONOMY_TIERS.IDLE_AUTONOMY,id:'mc.move',args:{to:{x:3,y:64,z:0},range:1,timeoutMs:3000},
  }).catch(()=>{});
  await started.promise;
  assert.equal(core.arbiter.lease.tier,AUTONOMY_TIERS.IDLE_AUTONOMY);

  // Higher-priority COMBAT_DEFENSE (30) cleanly preempts IDLE_AUTONOMY (60).
  await core.runReflex({
    epoch,stopGeneration:gen,sampleAt:101,
    tier:AUTONOMY_TIERS.COMBAT_DEFENSE,id:'mc.attack',args:{target:'zombie',maxHits:1},
  });
  await idleRun;
  assert.deepEqual(executed,['mc.move','mc.attack']);
  assert.equal(core.arbiter.lease,null);

  // Non-preemptible slot blocks even VITAL_ESCAPE (10) preemption while held.
  const locked=core.arbiter.acquire('atomic',epoch,AUTONOMY_TIERS.COGNITIVE_TASK,{nonPreemptible:true});
  const pending=core.arbiter.execute(locked,true,()=>releaseWork.promise);
  await core.runReflex({
    epoch,stopGeneration:gen,sampleAt:102,
    tier:AUTONOMY_TIERS.VITAL_ESCAPE,id:'mc.move',args:{to:{x:1,y:64,z:0},route:'safe'},hazard:'lava',safeOnly:true,
  });
  assert.equal(executed.length,2);
  releaseWork.resolve(); await pending; core.arbiter.release(locked);

  // BODY_MAINTENANCE (40) retains the body; the task reserves its next turn.
  const maintStarted=Promise.withResolvers(), maintFinish=Promise.withResolvers();
  body.execute=id=>{ maintStarted.resolve(); return maintFinish.promise; };
  const maint=core.runReflex({
    epoch,stopGeneration:gen,sampleAt:103,
    tier:AUTONOMY_TIERS.BODY_MAINTENANCE,id:'mc.use',args:{via:'held'},
  });
  await maintStarted.promise;
  assert.equal(core.arbiter.canPreempt(AUTONOMY_TIERS.COGNITIVE_TASK),false);
  core.reflexAdmissionWaitMs=25;
  const waitingByMaint=await core.call('run_script',{code:'return 1',request_id:'blocked-by-maint'});
  assert.equal(waitingByMaint.state,'running');
  assert.equal(waitingByMaint.phase,'waiting_for_body');
  const reserved=core.active;
  assert.equal(reserved.id,waitingByMaint.job_id);
  maintFinish.resolve({effects:'confirmed'}); await maint;
  assert.equal((await reserved.done).state,'ok');
});

test('StopLatch rejects missing stopGeneration, pre-stop sampleAt, missing hazard, and stays latched across death/respawn while permitting explicit run_script',async t=>{
  const body=new FakeBodyAdapter(), calls=[], policies=[], stopGens=[]; body.hasActiveHazard=h=>h==='lava'||h==='drowning';
  body.setAutonomyPolicy=p=>policies.push(p);
  const origSetStopGen=body.setStopGeneration?.bind(body);
  body.setStopGeneration=g=>{ stopGens.push(g); origSetStopGen?.(g); };
  body.execute=id=>{ calls.push(id); return {effects:'confirmed'}; };
  const core=new DaemonCore({
    body,
    profileMeta:new Map([['local',{name:'local',autoDefend:false}]]),
  });
  t.after(()=>core.close());
  await core.call('connect',{profile:'local'});
  assert.deepEqual(policies,[{autoDefend:false,home:null,defensiveEditAllowance:0}]);

  const e1=core.epoch;
  // Missing stopGeneration MUST be rejected even before stop().
  await core.runReflex({epoch:e1,tier:AUTONOMY_TIERS.IDLE_AUTONOMY,id:'mc.use',args:{via:'held'}});
  await core.runReflex({epoch:e1,stopGeneration:null,tier:AUTONOMY_TIERS.VITAL_ESCAPE,id:'mc.move',args:{to:{x:1,y:64,z:0},route:'safe'},hazard:'lava',safeOnly:true});
  assert.deepEqual(calls,[]);

  // Stop latches background autonomy and advances stopGeneration.
  await core.call('stop');
  const gen=core.stopLatch.stopGeneration, haltedAt=core.stopLatch.haltedAt;
  assert.equal(core.stopLatch.halted,true);
  assert.equal(gen,1);
  assert.equal(stopGens.at(-1),1);

  // Lifecycle death -> respawn bumps epoch but MUST NOT unlock StopLatch.
  body.emit('lifecycle',{epoch:e1,type:'death'});
  await new Promise(r=>setImmediate(r));
  body.emit('lifecycle',{epoch:core.epoch,type:'respawn'});
  await new Promise(r=>setImmediate(r));
  assert.equal(core.state,'ready');
  assert.ok(core.epoch>e1);
  assert.equal(core.stopLatch.halted,true);
  assert.equal(core.stopLatch.stopGeneration,gen);
  assert.equal(stopGens.at(-1),gen);

  const e3=core.epoch;
  // Pre-stop sampleAt (< haltedAt), missing sampleAt on typed proposal, missing hazard, non-fatal hazard, unsafe escape, and non-escape tiers MUST all be rejected.
  await core.runReflex({epoch:e3,stopGeneration:gen,sampleAt:haltedAt-1,tier:AUTONOMY_TIERS.VITAL_ESCAPE,id:'mc.move',args:{to:{x:1,y:64,z:0},route:'safe'},hazard:'lava',safeOnly:true});
  await core.runReflex({epoch:e3,stopGeneration:gen,tier:AUTONOMY_TIERS.VITAL_ESCAPE,id:'mc.move',args:{to:{x:1,y:64,z:0},route:'safe'},hazard:'lava',safeOnly:true});
  await core.runReflex({epoch:e3,stopGeneration:gen,sampleAt:haltedAt+10,survival:{id:'mc.move',args:{to:{x:1,y:64,z:0},route:'safe'}}});
  await core.runReflex({epoch:e3,stopGeneration:gen,sampleAt:haltedAt+10,tier:AUTONOMY_TIERS.VITAL_ESCAPE,id:'mc.move',args:{to:{x:1,y:64,z:0},route:'safe'},hazard:'creeper',safeOnly:true});
  await core.runReflex({epoch:e3,stopGeneration:gen,sampleAt:haltedAt+10,tier:AUTONOMY_TIERS.VITAL_ESCAPE,id:'mc.move',args:{to:{x:1,y:64,z:0},route:'wilderness'},hazard:'lava',safeOnly:false});
  await core.runReflex({epoch:e3,stopGeneration:gen,sampleAt:haltedAt+10,tier:AUTONOMY_TIERS.THREAT_RESPONSE,id:'mc.move',args:{awayFrom:{x:0,y:64,z:0},route:'safe'}});
  await core.runReflex({epoch:e3,stopGeneration:gen,sampleAt:haltedAt+10,tier:AUTONOMY_TIERS.COMBAT_DEFENSE,id:'mc.attack',args:{target:'zombie'}});
  await core.runReflex({epoch:e3,stopGeneration:gen,sampleAt:haltedAt+10,tier:AUTONOMY_TIERS.IDLE_AUTONOMY,id:'mc.use',args:{via:'held'}});
  assert.deepEqual(calls,[]);

  // Fresh post-stop fatal VITAL_ESCAPE with safeOnly:true runs even while halted.
  await core.runReflex({epoch:e3,stopGeneration:gen,sampleAt:haltedAt+15,tier:AUTONOMY_TIERS.VITAL_ESCAPE,id:'mc.move',args:{awayFrom:{x:0,y:64,z:0},route:'safe'},hazard:'drowning',safeOnly:true});
  assert.deepEqual(calls,['mc.move']);

  // 2-axis StopLatch: explicit run_script after tool_stop resumes autonomy cleanly.
  const res=await core.call('run_script',{code:'return 42',request_id:'post-stop-script'});
  assert.equal(res.state,'ok'); assert.equal(res.returned,42);
  assert.equal(core.stopLatch.halted,false);
  await core.runReflex({epoch:e3,stopGeneration:gen,sampleAt:haltedAt+20,tier:AUTONOMY_TIERS.IDLE_AUTONOMY,id:'mc.use',args:{via:'held'}});
  assert.deepEqual(calls,['mc.move','mc.use']);
});

test('idle gaze succeeds, fails and yields its lease without waking EventLog; pickup still reports',async t=>{
  const body=new FakeBodyAdapter(),runner={start:()=>({done:Promise.resolve({state:'ok',effects:'confirmed'}),stop(){}})};
  const core=new DaemonCore({body,runner});t.after(()=>core.close());
  await core.call('connect',{profile:'local'});
  const sample={epoch:core.epoch,stopGeneration:0,sampleAt:Date.now(),tier:AUTONOMY_TIERS.IDLE_AUTONOMY};
  const gaze={...sample,id:'mc.look',silent:true,args:{entityId:7}};
  const cursor=core.events.seq, controller=new AbortController();
  const waiting=core.events.waitForEvents({after:cursor,signal:controller.signal});
  body.execute=()=>({status:'ok',effects:'confirmed'});
  await core.runReflex(gaze);
  body.execute=()=>{throw new Error('target left');};
  await core.runReflex(gaze);
  assert.equal(core.events.seq,cursor);assert.equal(core.events.waiters.size,1);
  assert.equal(core.metrics.reflex.silent,2);assert.equal(core.metrics.reflex.failed,1);
  const rejected=assert.rejects(waiting,{code:'INTERRUPTED'});controller.abort();await rejected;
  for(const next of ['pickup','script']){
    const started=Promise.withResolvers();
    body.execute=(id,args,c)=>{
      if(id!=='mc.look')return {status:'ok',effects:'confirmed'};
      assert.equal(core.arbiter.lease.action,id);started.resolve();
      return new Promise((_,reject)=>c.signal.addEventListener('abort',()=>reject(new Error('preempted')),{once:true}));
    };
    const task=core.runReflex(gaze);await started.promise;
    if(next==='pickup')await core.runReflex({...sample,id:'mc.move',args:{to:{x:1,y:64,z:0},range:1}});
    else assert.equal((await core.call('run_script',{code:'return 1',request_id:'gaze-preempt'})).state,'ok');
    await task;assert.equal(core.arbiter.lease,null);
  }
  assert.deepEqual(core.events.read(cursor).events.filter(e=>e.type==='reflex').map(e=>e.action),['mc.move']);
  await core.call('stop');await core.runReflex({...gaze,stopGeneration:core.stopLatch.stopGeneration,sampleAt:Date.now()});
  assert.equal(core.metrics.reflex.silent,4);
});

test('Driver-shaped reflex event flows through DaemonCore -> BodySlot preemption and emits typed reflex event',async t=>{
  const body=new FakeBodyAdapter(), core=new DaemonCore({body});
  t.after(()=>core.close());
  await core.call('connect',{profile:'local'});
  const epoch=core.epoch, gen=core.stopLatch.stopGeneration;
  const idleStarted=Promise.withResolvers(), calls=[];
  body.execute=(id,args,ctx)=>{
    calls.push({id,args});
    if (id==='mc.move') {
      idleStarted.resolve();
      return new Promise((_,reject)=>ctx.signal.addEventListener('abort',()=>reject(new Error('preempted')),{once:true}));
    }
    return {effects:'confirmed'};
  };
  body.emit('reflex',{
    kind:'autonomy_proposal',epoch,stopGeneration:gen,sampleAt:Date.now(),
    tier:AUTONOMY_TIERS.IDLE_AUTONOMY,id:'mc.move',args:{to:{x:1,y:64,z:0},range:1,timeoutMs:3000},
  });
  await idleStarted.promise;
  body.emit('reflex',{
    kind:'autonomy_proposal',epoch,stopGeneration:gen,sampleAt:Date.now()+1,
    tier:AUTONOMY_TIERS.COMBAT_DEFENSE,id:'mc.attack',args:{target:'zombie',maxHits:1},
  });
  await new Promise(r=>setTimeout(r,30));
  assert.deepEqual(calls.map(c=>c.id),['mc.move','mc.attack']);
  assert.equal(core.arbiter.lease,null);
  const reflexEv=core.events.read().events.find(e=>e.type==='reflex' && e.action==='mc.attack');
  assert.ok(reflexEv); assert.equal(reflexEv.tier,AUTONOMY_TIERS.COMBAT_DEFENSE);
});

test('EventLog wakes immediately with gap=true when after > seq after restart and bounds evictedRanges to 64',async()=>{
  const restarted=new EventLog({clock:()=>1});
  const emptyWait=await Promise.race([
    restarted.waitForEvents({after:50,waitS:45}),
    new Promise((_,reject)=>setTimeout(()=>reject(new Error('stalled')),500)),
  ]);
  assert.deepEqual(emptyWait,{events:[],next_cursor:0,gap:true,dropped:0});

  restarted.append('query',{text:'one'});
  restarted.append('query',{text:'two'});
  restarted.append('query',{text:'three'});
  const paged=restarted.read(50,2);
  assert.equal(paged.gap,true);
  assert.equal(paged.next_cursor,2);
  assert.deepEqual(paged.events.map(e=>e.text),['one','two']);
  const rest=restarted.read(paged.next_cursor,2);
  assert.equal(rest.gap,false);
  assert.deepEqual(rest.events.map(e=>e.text),['three']);

  // Create >64 disjoint evicted ranges by filling capacity with alternating query & noise, then evicting noise.
  const bounded=new EventLog({capacity:150,clock:()=>1});
  for(let i=0;i<75;i++){
    bounded.append('query',{i});
    bounded.append('low_health',{i},{noise:true});
  }
  for(let i=0;i<70;i++) bounded.append('query',{extra:i});
  assert.ok(bounded.evictedRanges.length<=64,`expected <=64 ranges, got ${bounded.evictedRanges.length}`);
  assert.equal(bounded.evictedRanges[0][0],1);
  const watermarkHi=bounded.evictedRanges[0][1];
  assert.equal(bounded.read(0).gap,true);
  assert.equal(bounded.read(watermarkHi-1).gap,true);
  assert.equal(bounded.read(bounded.seq).gap,false);
});

test('DaemonCore preserves unknown effects monotonically, revokes on runner signal/unawaited write, and cancels sync wait on abort',async t=>{
  // 1. Monotonic effects merge (unknown never downgrades to partial) + unawaited write revocation prevents BODY_BUSY.
  const body=new FakeBodyAdapter(), core=new DaemonCore({body,cleanupMs:40});
  t.after(()=>core.close());
  let runnerDispatch;
  core.runner={start:(_code,dispatch)=>{ runnerDispatch=dispatch; return {done:runnerTask.promise,stop(){}}; }};
  let runnerTask=Promise.withResolvers();
  await core.call('connect',{profile:'local'});

  const writeGate=Promise.withResolvers();
  body.execute=(_id,_args,ctx)=>{
    if (failWithPartial) {
      return Promise.reject(new ContractError(E.UNCONFIRMED_EFFECT,'partial write',{details:{effects:'partial',confirmedBlocks:2}}));
    }
    return new Promise((_,reject)=>ctx.signal.addEventListener('abort',()=>reject(new Error('stopped')),{once:true}));
  };
  let failWithPartial=true;
  const resPromise=core.call('run_script',{code:'x',request_id:'mono'});
  await Promise.resolve();
  await assert.rejects(runnerDispatch('mc.move',{to:{x:1,y:64,z:0}}),{code:E.UNCONFIRMED_EFFECT});
  // Even though runner stopped with effects:'unknown' while lastWriteError had details.effects:'partial', receipt keeps 'unknown'.
  const stopPromise=core.call('stop');
  runnerTask.resolve({state:'stopped',effects:'unknown'});
  const receipt=await resPromise; await stopPromise;
  assert.equal(receipt.effects,'unknown');
  assert.equal(receipt.body_progress.effects,'partial');

  // Unawaited write still in flight when runner resolves OK triggers revoke instead of leaking lease -> next script succeeds.
  failWithPartial=false;
  runnerTask=Promise.withResolvers();
  const okWithDangling=core.call('run_script',{code:'dangling',request_id:'dangling'});
  await Promise.resolve();
  const danglingWrite=runnerDispatch('mc.move',{to:{x:2,y:64,z:0}}).catch(()=>{});
  await Promise.resolve();
  runnerTask.resolve({state:'ok',effects:'confirmed',returned:7});
  await okWithDangling; await danglingWrite;
  assert.equal(core.arbiter.lease,null);

  // 2. Runner signal abort threads to ctx.signal AND revokes body lease immediately before runnerTask settles.
  runnerTask=Promise.withResolvers();
  const runnerAbort=new AbortController();
  let observedSignal;
  const stopControlsCalled=Promise.withResolvers();
  body.stopControls=()=>{ stopControlsCalled.resolve(); return true; };
  body.execute=(_id,_args,ctx)=>{
    observedSignal=ctx.signal;
    return new Promise((_,reject)=>ctx.signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}));
  };
  const timeoutJob=core.call('run_script',{code:'timeout',request_id:'sig-thread'});
  await Promise.resolve();
  const pendingRpc=runnerDispatch('mc.move',{to:{x:3,y:64,z:0}},{signal:runnerAbort.signal}).catch(err=>err);
  await Promise.resolve();
  runnerAbort.abort(new ContractError(E.TIMEOUT,'Runner wall-clock limit reached.'));
  await stopControlsCalled.promise;
  assert.equal(observedSignal.aborted,true);
  await pendingRpc;
  runnerTask.resolve({state:'error',effects:'unknown',error:{code:'TIMEOUT',message:'Runner wall-clock limit reached.'}});
  const timeoutReceipt=await timeoutJob;
  assert.equal(timeoutReceipt.state,'error');
  assert.equal(timeoutReceipt.error.code,'TIMEOUT');

  // 3. Sync wait races signal abort without lingering timer or setting job.synced = false.
  body.execute=()=>({effects:'confirmed'});
  runnerTask=Promise.withResolvers();
  const clientAbort=new AbortController();
  const slowCore=new DaemonCore({body,syncWaitMs:5000,runner:{start:()=>({done:runnerTask.promise,stop(){}})}});
  t.after(async()=>{ runnerTask.resolve({state:'ok',effects:'confirmed'}); await slowCore.close(); });
  await slowCore.call('connect',{profile:'local'});
  const slowCall=slowCore.call('run_script',{code:'slow',request_id:'abort-wait'},{signal:clientAbort.signal});
  await Promise.resolve();
  const job=[...slowCore.jobs.values()][0];
  clientAbort.abort();
  await assert.rejects(slowCall,{code:'INTERRUPTED'});
  assert.equal(job.synced,true);
  assert.equal(slowCore.events.queryListeners.size,0);
});

test('DaemonCore handles stop edge cases, say control/section chars, once pre-start errors, lifecycle events, mid-login respawn, and bounded retention',async t=>{
  const body=new FakeBodyAdapter(), core=new DaemonCore({body});
  t.after(()=>core.close());
  await core.call('connect',{profile:'local'});

  // say rejects control chars and § before trim.
  for (const badText of ['hello\n','hello\r','hello\t','\x1b[31mhi','\u00a7cred']) {
    await assert.rejects(core.call('say',{text:badText,request_id:'bad-'+badText}),{code:'POLICY_DENIED'});
  }

  // once() removes rejected pre-start request_id so retry works (both say async error and run_script pre-start interrupt).
  const origChat=body.chat.bind(body);
  let failChat=true;
  body.chat=line=>{ if (failChat) return Promise.reject(new Error('chat drop')); return origChat(line); };
  await assert.rejects(core.call('say',{text:'retry me',request_id:'say-retry'}),/chat drop/);
  failChat=false;
  await new Promise(r=>setTimeout(r,LIMITS.SAY_MIN_INTERVAL_MS+5));
  assert.deepEqual(await core.call('say',{text:'retry me',request_id:'say-retry'}),{sent:true});

  const revokeGate=Promise.withResolvers();
  body.stopControls=()=>revokeGate.promise;
  core.arbiter.acquire('idle',core.epoch).priority='idle';
  const interruptedScript=core.call('run_script',{code:'return 99',request_id:'script-retry'});
  await Promise.resolve();
  const stopCall=core.call('stop');
  revokeGate.resolve(true);
  await stopCall;
  await assert.rejects(interruptedScript,{code:'INTERRUPTED'});
  body.stopControls=()=>true;
  const retried=await core.call('run_script',{code:'return 99',request_id:'script-retry'});
  assert.equal(retried.state,'ok'); assert.equal(retried.returned,99);

  // stop({ job_id }) on finished job returns its receipt idempotently WITHOUT mutating stopLatch or revoking stray lease.
  const prevGen=core.stopLatch.stopGeneration;
  core.arbiter.acquire('reflex',core.epoch,AUTONOMY_TIERS.IDLE_AUTONOMY);
  const stoppedFinished=await core.call('stop',{job_id:retried.job_id});
  assert.equal(stoppedFinished.job_id,retried.job_id);
  assert.equal(core.stopLatch.stopGeneration,prevGen);
  assert.notEqual(core.arbiter.lease,null);
  await core.call('stop');
  assert.equal(core.stopLatch.stopGeneration,prevGen+1);
  assert.equal(core.arbiter.lease,null);

  // stop() while body_dirty && !lease returns { state: 'stopped', body_dirty: true } cleanly.
  core.arbiter.dirty=true;
  assert.deepEqual(await core.call('stop'),{state:'stopped',body_dirty:true});
  await core.call('disconnect');

  // Mid-login death/respawn resolves connect() with controller intact and appends non-noise death/respawn/dimension events.
  let spawnCount=0;
  const spawn1=Promise.withResolvers(), spawn2=Promise.withResolvers();
  body.waitForSpawn=()=>++spawnCount===1?spawn1.promise:spawn2.promise;
  const connecting=core.call('connect',{profile:'local'},{client:'driver-a'});
  await Promise.resolve(); await Promise.resolve();
  assert.equal(core.state,'spawning');
  body.emit('lifecycle',{epoch:core.epoch,type:'death'});
  body.emit('lifecycle',{epoch:core.epoch,type:'respawn'});
  spawn2.resolve();
  const connected=await connecting;
  assert.equal(connected.state,'ready');
  assert.equal(connected.controller,'driver-a');
  body.emit('lifecycle',{epoch:core.epoch,type:'dimension',dimension:'the_nether'});
  await new Promise(r=>setImmediate(r));
  const lifecycleEvs=core.events.read().events.filter(e=>['death','respawn','dimension'].includes(e.type));
  assert.deepEqual(lifecycleEvs.map(e=>e.type),['death','respawn','dimension']);
  assert.equal(lifecycleEvs[2].dimension,'the_nether');

  // Bounded retention: jobs <= 200 completed (+ active), requests <= 500, deliveredJobs <= 500.
  core.runner={start:()=>({done:Promise.resolve({state:'ok',effects:'confirmed',returned:1}),stop(){}})};
  for (let i=0;i<210;i++) await core.call('run_script',{code:'return 1',request_id:'job-'+i},{client:'driver-a'});
  assert.equal(core.jobs.size,200);
  for (let i=210;i<520;i++) core.once('req-'+i,'sig-'+i,()=>i);
  assert.equal(core.requests.size,500);
  for (let i=0;i<520;i++) core.recordDelivery({job_id:'del-'+i});
  assert.equal(core.deliveredJobs.size,500);

  // Mid-login death/respawn where post-respawn waitForSpawn rejects leaves state OFFLINE and clears controller.
  await core.call('disconnect',{},{client:'driver-a'});
  let failSpawnCalls=0;
  const failSpawn1=Promise.withResolvers();
  body.waitForSpawn=()=>++failSpawnCalls===1?failSpawn1.promise:Promise.reject(new Error('spawn failed'));
  const failedConn=core.call('connect',{profile:'local'},{client:'driver-b'});
  await Promise.resolve(); await Promise.resolve();
  body.emit('lifecycle',{epoch:core.epoch,type:'death'});
  body.emit('lifecycle',{epoch:core.epoch,type:'respawn'});
  await assert.rejects(failedConn,{code:'NOT_CONNECTED'});
  assert.equal(core.state,'offline');
  assert.equal(core.controller,null);
});

test('DaemonCore supports multi-profile resolveProfileServices and explicit bounded transient reconnect without altering default offline semantics',async t=>{
  const alphaBody=new FakeBodyAdapter(), betaBody=new FakeBodyAdapter();
  const cores=[];
  const alphaCore=new DaemonCore({
    profiles:['alpha','beta'],
    profileMeta:new Map([['alpha',{name:'alpha',autoDefend:true}],['beta',{name:'beta',autoDefend:false}]]),
    resolveProfileServices:profile=>profile==='alpha'
      ? {owners:new OwnerRegistry({owners:['Alice']}),commandPolicy:new CommandPolicy({cheatShortcuts:false}),body:alphaBody}
      : {owners:new OwnerRegistry({owners:['Bob']}),commandPolicy:new CommandPolicy({cheatShortcuts:true}),body:betaBody},
  });
  cores.push(alphaCore);
  t.after(()=>Promise.all(cores.map(c=>c.close())));

  await alphaCore.call('connect',{profile:'alpha'});
  alphaBody.playerChat('Alice','hi');
  assert.equal(alphaCore.events.read().events.at(-1).type,'query');
  assert.equal(alphaCore.status().cheat_shortcuts,false);

  await alphaCore.call('disconnect');
  await alphaCore.call('connect',{profile:'beta'});
  assert.equal(alphaCore.status().cheat_shortcuts,true);
  alphaBody.playerChat('Alice','stale');
  betaBody.playerChat('Bob','yo');
  assert.equal(alphaCore.events.read().events.at(-1).text,'yo');
  assert.equal(betaBody.logins,1);

  // Default DaemonCore goes immediately offline on 'end'.
  alphaCore.body.emit('lifecycle',{epoch:alphaCore.epoch,type:'end'});
  await new Promise(r=>setImmediate(r));
  assert.equal(alphaCore.state,'offline');

  // With explicit reconnect config, non-kicked transient 'end' reconnects up to maxAttempts, while 'kicked' stays offline.
  const recBody=new FakeBodyAdapter();
  const recCore=new DaemonCore({body:recBody,reconnect:{maxAttempts:2,baseDelayMs:10,maxDelayMs:20}});
  cores.push(recCore);
  await recCore.call('connect',{profile:'local'});
  recBody.emit('lifecycle',{epoch:recCore.epoch,type:'end',reason:'ECONNRESET'});
  await new Promise(r=>setTimeout(r,60));
  assert.equal(recCore.state,'ready');
  assert.equal(recBody.logins,2);

  recBody.emit('lifecycle',{epoch:recCore.epoch,type:'kicked',reason:'banned'});
  await new Promise(r=>setTimeout(r,50));
  assert.equal(recCore.state,'offline');
  assert.equal(recBody.logins,2);
});

test('desktopCompact RuntimeStateTracker refreshes anchor every 8 auto-deltas and compresses >=70% over 64 renders', () => {
  const tracker = new RuntimeStateTracker({ desktopCompact: true });
  const legacy = new RuntimeStateTracker();
  const baseInv = Object.fromEntries(Array.from({ length: 16 }, (_, i) => ['item_' + i, i + 1]));
  let x = 10.2, food = 20, cobble = 32;
  let legacyTotal = 0, compactTotal = 0, anchorRev = 0;
  const fullIndices = [];
  const deltaBaseRevs = [];

  for (let i = 0; i < 64; i++) {
    if (i % 4 === 1) x += 1.5;
    else if (i % 4 === 3) x += 0.15;
    if (i % 5 === 0) cobble += 2;
    if (i % 15 === 0 && i > 0) food = Math.max(15, food - 1);
    const state = {
      position: { dimension: 'overworld', pos: { x, y: 64, z: -5.5 }, yaw: (i * 0.3) % 3, pitch: 0.1 },
      vitals: { health: 20, food },
      inventory: { ...baseInv, cobblestone: cobble },
      effects: [],
      nearby: i >= 20 && i < 28 ? [{ id: 1, name: 'zombie', type: 'mob', pos: { x: x + 5, y: 64, z: -5.5 } }] : [],
      active_job: i % 16 === 1 ? 'job-' + i : null,
    };
    legacyTotal += legacy.render(state).length;
    const rendered = tracker.render(state, anchorRev ? { baseRev: anchorRev } : {});
    compactTotal += rendered.length;

    assert.match(rendered, /\bepoch="0"/);
    assert.match(rendered, /\boffline="false"/);
    assert.match(rendered, /\bstale="false"/);
    const rev = Number(rendered.match(/\brev="(\d+)"/)[1]);
    const baseMatch = rendered.match(/\bbase_rev="(\d+)"/);
    if (!baseMatch) {
      fullIndices.push(i);
      anchorRev = rev;
    } else {
      const b = Number(baseMatch[1]);
      assert.equal(b, anchorRev); // strictly anchor-relative, never chained delta-on-delta
      deltaBaseRevs.push(b);
    }
  }

  // Fresh full anchor every 8 auto-deltas -> indices 0, 9, 18, 27, 36, 45, 54, 63.
  assert.deepEqual(fullIndices, [0, 9, 18, 27, 36, 45, 54, 63]);
  assert.equal(deltaBaseRevs.length, 56);
  const pctVsLegacy = (1 - compactTotal / legacyTotal) * 100;
  const pctVsV3 = (1 - compactTotal / 36259) * 100;
  assert.ok(compactTotal <= 10877, `expected compactTotal <= 10877, got ${compactTotal}`);
  assert.ok(pctVsV3 >= 70, `expected >=70% reduction vs 36259, got ${pctVsV3.toFixed(1)}%`);
  assert.ok(pctVsLegacy >= 69, `expected >=69% reduction vs legacy ${legacyTotal}, got ${pctVsLegacy.toFixed(1)}%`);

  // Verify epoch, offline_change, gap, force_full, and anchor_mismatch force full anchors.
  assert.match(tracker.render({ position: null, vitals: null }, { offline: true, baseRev: anchorRev }), /offline="true" stale="true"/);
  assert.equal(tracker.lastRenderStats.fullReason, 'offline_change');
  tracker.render({ position: null, vitals: null }, { epoch: 2, offline: true, baseRev: anchorRev });
  assert.equal(tracker.lastRenderStats.fullReason, 'epoch');
  tracker.render({ position: null, vitals: null }, { epoch: 2, offline: true, gap: true, baseRev: tracker.anchorRev });
  assert.equal(tracker.lastRenderStats.fullReason, 'gap');
  tracker.render({ position: null, vitals: null }, { epoch: 2, offline: true, forceFull: true, baseRev: tracker.anchorRev });
  assert.equal(tracker.lastRenderStats.fullReason, 'force_full');
  tracker.render({ position: { x: 2, y: 64, z: 2 }, vitals: { health: 20, food: 20 } }, { epoch: 2, offline: false, baseRev: tracker.anchorRev });
  assert.equal(tracker.lastRenderStats.fullReason, 'offline_change');
  tracker.render({ position: { x: 3, y: 64, z: 2 }, vitals: { health: 20, food: 20 } }, { epoch: 2, offline: false, baseRev: tracker.anchorRev });
  assert.equal(tracker.lastRenderStats.isDelta ?? !tracker.lastRenderStats.fullReason, true);
  // Chaining off latest confirmed rev stays delta inside the active anchor window, while a stale rev < anchorRev triggers anchor_mismatch.
  const chained = tracker.render({ position: { x: 4, y: 64, z: 2 }, vitals: { health: 20, food: 20 } }, { epoch: 2, offline: false, baseRev: tracker.rev });
  assert.equal(tracker.lastRenderStats.fullReason, null);
  assert.match(chained, /\bbase_rev="/);
  for (let k = 0; k < 6; k++) {
    tracker.render({ position: { x: 5 + k, y: 64, z: 2 }, vitals: { health: 20, food: 20 } }, { epoch: 2, offline: false, baseRev: tracker.rev });
  }
  // 8th auto-delta refreshes periodic_anchor.
  tracker.render({ position: { x: 12, y: 64, z: 2 }, vitals: { health: 20, food: 20 } }, { epoch: 2, offline: false, baseRev: tracker.rev });
  assert.equal(tracker.lastRenderStats.fullReason, 'periodic_anchor');
  tracker.render({ position: { x: 13, y: 64, z: 2 }, vitals: { health: 20, food: 20 } }, { epoch: 2, offline: false, baseRev: tracker.anchorRev - 1 });
  assert.equal(tracker.lastRenderStats.fullReason, 'anchor_mismatch');
});

test('desktopCompact preserves structured returns and hard diagnostics, and omits only redundant receipt fields', async t => {
  const body = new FakeBodyAdapter({ inventory: { oak_planks: 4 } });
  let nextResult;
  const runner = {
    start: () => ({
      done: Promise.resolve(nextResult),
      stop() {},
    }),
  };
  const core = new DaemonCore({ body, runner, desktopCompact: true });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // 1. Eligible receipt with compactEligible=true, >2400B returned, mundane stderr, empty stdout, all-zero truncated.
  const hugeReturned = { summary: 'ok', items: Array.from({ length: 120 }, (_, i) => ({ slot: i, count: 64 })) };
  nextResult = Object.defineProperty({
    state: 'ok',
    elapsed_ms: 12,
    api_calls: 2,
    effects: 'confirmed',
    stdout: '',
    stderr: '{"id":"mc.use","via":"block","effects":"confirmed"}',
    returned: hugeReturned,
    truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
  }, 'compactEligible', { value: true });

  const r1 = await core.call('run_script', { code: 'return 1', request_id: 'compact-fold' });
  assert.equal('compactEligible' in r1, false);
  assert.equal('stderr' in r1, false);
  assert.equal('stdout' in r1, false);
  assert.equal('truncated' in r1, false);
  assert.deepEqual(r1.returned,hugeReturned);
  assert.equal('returned_preview' in r1,false);
  assert.equal(core.metricsSnapshot().smoothness.receipt_outcomes.recovery_lookups,0);

  // Idempotent replay with same request_id + different state_rev/full_state works without REQUEST_CONFLICT.
  const r1Replay = await core.call('run_script', { code: 'return 1', request_id: 'compact-fold', full_state: true, state_rev: 1 });
  assert.equal(r1Replay.job_id, r1.job_id);
  assert.doesNotMatch(r1Replay.runtime_state, /base_rev=/);

  // status(job_id) keeps full returned payload while compacting mundane stderr under desktopCompact!
  const fullStatus = await core.call('status', { job_id: r1.job_id });
  assert.deepEqual(fullStatus.returned, hugeReturned);
  assert.equal('stderr' in fullStatus, false);
  assert.equal('returned_preview' in fullStatus, false);

  // Returned payloads <= 2400B (e.g. ~600B) stay inline without folding.
  const mediumReturned = { summary: 'ok', items: Array.from({ length: 20 }, (_, i) => ({ slot: i, count: 64 })) };
  nextResult = Object.defineProperty({
    state: 'ok',
    elapsed_ms: 8,
    api_calls: 1,
    effects: 'confirmed',
    stdout: '',
    stderr: '{"id":"mc.use","via":"block","effects":"confirmed"}',
    returned: mediumReturned,
    truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
  }, 'compactEligible', { value: true });
  const rMid = await core.call('run_script', { code: 'return 1.5', request_id: 'compact-medium-inline' });
  assert.deepEqual(rMid.returned, mediumReturned);
  assert.equal('returned_preview' in rMid, false);
  assert.equal('stderr' in rMid, false);

  // 2. Even a diagnostic receipt preserves the original structured return.
  nextResult = Object.defineProperty({
    state: 'ok',
    elapsed_ms: 15,
    api_calls: 3,
    effects: 'confirmed',
    stdout: '',
    stderr: '{"id":"mc.dig","error":{"code":"NO_PATH","message":"caught"}}',
    returned: hugeReturned,
    truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
  }, 'compactEligible', { value: false });
  const r2 = await core.call('run_script', { code: 'return 2', request_id: 'compact-ineligible' });
  assert.deepEqual(r2.returned,hugeReturned);
  assert.equal('returned_preview' in r2,false);
  assert.match(r2.stderr, /NO_PATH/);
  assert.ok(r2.truncated);
  const r2Full = await core.call('status', { job_id: r2.job_id });
  assert.deepEqual(r2Full.returned, hugeReturned);

  // 2b. Small returned (<= 2400 chars) with compactEligible=false stays inline alongside stderr and truncated.
  nextResult = Object.defineProperty({
    state: 'ok',
    elapsed_ms: 12,
    api_calls: 2,
    effects: 'confirmed',
    stdout: '',
    stderr: '{"id":"mc.dig","error":{"code":"NO_PATH","message":"small"}}',
    returned: { ok: true, small: 42 },
    truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
  }, 'compactEligible', { value: false });
  const r2Small = await core.call('run_script', { code: 'return 22', request_id: 'compact-ineligible-small' });
  assert.deepEqual(r2Small.returned, { ok: true, small: 42 });
  assert.match(r2Small.stderr, /NO_PATH/);
  assert.ok(r2Small.truncated);
  assert.equal('returned_preview' in r2Small, false);

  // 3. Fallback when compactEligible is missing: ticket_id in stderr blocks compaction, clean stderr compacts.
  nextResult = {
    state: 'ok',
    elapsed_ms: 8,
    api_calls: 1,
    effects: 'confirmed',
    stdout: 'kept',
    stderr: '{"id":"mc.window","ticket_id":"t-1","effects":"confirmed"}',
    returned: { ticket_id: 't-1' },
    truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
  };
  const r3 = await core.call('run_script', { code: 'return 3', request_id: 'fallback-ticket' });
  assert.match(r3.stderr, /ticket_id/);
  assert.deepEqual(r3.returned, { ticket_id: 't-1' });
});

test('desktopCompact removes duplicate evidence but keeps unique counts and unknown writes', async t=>{
  const first={id:'mc.dig',status:'blocked',reason:'out_of_reach',pos:{x:4,y:64,z:0}};
  const repeated={...first,effects:'confirmed'};
  const unknown={id:'mc.dig',status:'unconfirmed',reason:'confirm_timeout',effects:'unknown',pos:{x:5,y:64,z:0}};
  let rows=[repeated,unknown];
  const runner={start:()=>({done:Promise.resolve(Object.defineProperty({
    state:'ok',effects:'unknown',returned:{first_blocker:repeated},body_progress:{first_blocker:first,remaining:2},
    stderr:rows.map(row=>JSON.stringify(row)).join('\n'),
  },'stderrRows',{value:rows})),stop(){}})};
  const core=new DaemonCore({body:new FakeBodyAdapter(),runner,desktopCompact:true});
  t.after(()=>core.close());
  await core.call('connect',{profile:'local'});

  const compact=await core.call('run_script',{code:'return null;',request_id:'dedup-evidence'});
  assert.deepEqual(compact.returned.first_blocker,repeated);
  assert.deepEqual(compact.body_progress,{remaining:2});
  assert.deepEqual(JSON.parse(compact.stderr),unknown);
  const raw=await core.call('status',{job_id:compact.job_id},{desktopCompact:false});
  assert.deepEqual(raw.body_progress.first_blocker,first);
  assert.equal(raw.stderr.split('\n').length,2);

  const counted={...repeated,calls:2};
  rows=[counted,unknown];
  const next=await core.call('run_script',{code:'return null;',request_id:'unique-evidence'});
  assert.deepEqual(next.stderr.split('\n').map(JSON.parse),[counted,unknown]);
});

test('runReflex waits for old emitter settlement + resamples THREAT_RESPONSE on preemption; stop() requires terrain hazard and zero edits', async t => {
  const body = new FakeBodyAdapter();
  const core = new DaemonCore({ body });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const epoch = core.epoch;
  let gen = core.stopLatch.stopGeneration;
  const idleStarted = Promise.withResolvers();
  const idleRelease = Promise.withResolvers();
  const timeline = [];

  body.execute = async (id, args, ctx) => {
    timeline.push(`exec:${id}:${JSON.stringify(args)}`);
    if (id === 'mc.move' && args?.to) {
      idleStarted.resolve();
      await new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
    }
    return { effects: 'confirmed' };
  };

  let resampledArgs = null;
  body.resampleReflex = async (intent) => {
    timeline.push(`resample:${intent.id}`);
    resampledArgs = { awayFrom: { x: 9, y: 64, z: 9 }, distance: 10, route: 'safe' };
    return {
      kind: 'autonomy_proposal',
      tier: AUTONOMY_TIERS.THREAT_RESPONSE,
      id: 'mc.move',
      args: resampledArgs,
      safeOnly: true,
      sampleAt: Date.now(),
    };
  };

  const idleTask = core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    id: 'mc.move',
    args: { to: { x: 1, y: 64, z: 0 }, range: 1, timeoutMs: 3000 },
  }).catch(() => { timeline.push('idle:settled'); });
  await idleStarted.promise;

  // Preempt idle with THREAT_RESPONSE; queued stale direction (from x:1) must be replaced by fresh resample (from x:9) AFTER cleanup!
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 1,
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    id: 'mc.move',
    args: { awayFrom: { x: 1, y: 64, z: 0 }, distance: 8, route: 'safe' },
    safeOnly: true,
  });
  await idleTask;
  assert.ok(timeline.includes('resample:mc.move'));
  const execRetreat = timeline.find((entry) => entry.startsWith('exec:mc.move:') && entry.includes('"awayFrom"'));
  assert.ok(execRetreat.includes('"x":9'));
  assert.ok(timeline.indexOf('resample:mc.move') < timeline.indexOf(execRetreat));

  // If resample returns null (threat cleared), stale retreat does not run.
  body.resampleReflex = async () => null;
  const idle2Started = Promise.withResolvers();
  body.execute = async (id, args, ctx) => {
    timeline.push(`exec2:${id}`);
    if (id === 'mc.move' && args?.to) {
      idle2Started.resolve();
      await new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
    }
    return { effects: 'confirmed' };
  };
  const idle2 = core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 2,
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    id: 'mc.move',
    args: { to: { x: 1, y: 64, z: 0 }, range: 1, timeoutMs: 3000 },
  }).catch(() => {});
  await idle2Started.promise;
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 3,
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    id: 'mc.move',
    args: { awayFrom: { x: 2, y: 64, z: 0 }, distance: 8, route: 'safe' },
    safeOnly: true,
  });
  await idle2;
  assert.equal(timeline.filter((e) => e === 'exec2:mc.move').length, 1);

  // After stop(), !safeOnly alone is insufficient: block-editing/combat/pickup/maintenance capabilities are rejected even with safeOnly:true + hazard:'lava'!
  await core.call('stop');
  gen = core.stopLatch.stopGeneration;
  const haltedAt = core.stopLatch.haltedAt;
  const postStopExecuted = [];
  body.resampleReflex = undefined;
  let activeTerrainHazard = true;
  body.hasActiveHazard = (h) => activeTerrainHazard && h === 'lava';
  body.execute = (id) => { postStopExecuted.push(id); return { effects: 'confirmed' }; };

  const rejectedAfterStop = [
    { id: 'mc.dig', args: { pos: { x: 1, y: 64, z: 0 } }, hazard: 'lava', safeOnly: true },
    { id: 'mc.use', args: { via: 'block', aim: { pos: { x: 1, y: 63, z: 0 } }, want: { block: 'dirt' } }, hazard: 'lava', safeOnly: true },
    { id: 'mc.attack', args: { target: 'zombie' }, hazard: 'lava', safeOnly: true },
    { id: 'mc.equip', args: { item: 'cooked_beef' }, hazard: 'lava', safeOnly: true },
    { id: 'mc.use', args: { via: 'held' }, hazard: 'lava', safeOnly: true },
    { id: 'mc.move', args: { to: { x: 2, y: 64, z: 0 }, route: 'wilderness' }, hazard: 'lava', safeOnly: true },
    { id: 'mc.move', args: { to: { x: 2, y: 64, z: 0 }, route: 'safe' }, hazard: 'lava', safeOnly: true, hazardConfirmed: false },
  ];
  for (const p of rejectedAfterStop) {
    await core.runReflex({
      kind: 'autonomy_proposal',
      epoch,
      stopGeneration: gen,
      sampleAt: haltedAt + 10,
      tier: AUTONOMY_TIERS.VITAL_ESCAPE,
      ...p,
    });
  }
  activeTerrainHazard = false;
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: haltedAt + 11,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 2, y: 64, z: 0 }, route: 'safe' },
    hazard: 'lava',
    safeOnly: true,
  });
  assert.deepEqual(postStopExecuted, []);

  activeTerrainHazard = true;
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: haltedAt + 12,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 2, y: 64, z: 0 }, route: 'safe' },
    hazard: 'lava',
    safeOnly: true,
  });
  assert.deepEqual(postStopExecuted, ['mc.move']);
});

test('non-urgent BODY_MAINTENANCE (urgent: false) does not cancel COGNITIVE_TASK while urgent: true preempts cleanly', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { cooked_beef: 2 } });
  let runnerDispatch;
  let task = Promise.withResolvers();
  const runner = {
    start: (_code, dispatch) => {
      runnerDispatch = dispatch;
      return {
        done: task.promise,
        stop() { task.resolve({ state: 'stopped', effects: 'unknown' }); },
      };
    },
  };
  const core = new DaemonCore({ body, runner, syncWaitMs: 5000 });
  t.after(async () => {
    task.resolve({ state: 'ok', effects: 'confirmed', returned: 'done' });
    await core.close();
  });
  await core.call('connect', { profile: 'local' });

  const epoch = core.epoch;
  const gen = core.stopLatch.stopGeneration;
  const writeStarted = Promise.withResolvers();
  const writeGate = Promise.withResolvers();
  const executed = [];
  body.execute = async (id) => {
    executed.push(id);
    if (id === 'mc.move') {
      writeStarted.resolve();
      await writeGate.promise;
    }
    return { effects: 'confirmed' };
  };

  // Start a COGNITIVE_TASK run_script holding the body lease.
  const job1Promise = core.call('run_script', { code: 'work1', request_id: 'non-urgent-check' });
  await Promise.resolve();
  const rpc1 = runnerDispatch('mc.move', { to: { x: 1, y: 64, z: 0 } });
  await writeStarted.promise;
  assert.equal(core.arbiter.lease.tier, AUTONOMY_TIERS.COGNITIVE_TASK);

  // urgent: false BODY_MAINTENANCE must NOT cancel active COGNITIVE_TASK.
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    id: 'mc.use',
    args: { via: 'held' },
    urgent: false,
  });
  assert.equal(core.active.stopping, false);
  assert.deepEqual(executed, ['mc.move']);

  writeGate.resolve();
  await rpc1;
  task.resolve({ state: 'ok', effects: 'confirmed', returned: 'finished' });
  const job1 = await job1Promise;
  assert.equal(job1.state, 'ok');
  assert.equal(job1.returned, 'finished');

  // urgent: true BODY_MAINTENANCE pauses (suspends & resumes) COGNITIVE_TASK cleanly without killing it; VITAL_ESCAPE cancels it.
  task = Promise.withResolvers();
  const write2Started = Promise.withResolvers();
  body.execute = (id, _args, ctx) => {
    executed.push(id);
    if (id === 'mc.move') {
      write2Started.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
    }
    return { effects: 'confirmed' };
  };
  const job2Promise = core.call('run_script', { code: 'work2', request_id: 'urgent-pause' });
  await Promise.resolve();
  const rpc2 = runnerDispatch('mc.move', { to: { x: 2, y: 64, z: 0 } });
  await write2Started.promise;

  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 1,
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    id: 'mc.use',
    args: { via: 'held' },
    urgent: true,
  });
  const rpc2Res = await rpc2;
  assert.deepEqual(rpc2Res, {
    status: 'blocked',
    reason: 'paused_by_reflex',
    dispatch: 'notSent',
    effects: 'confirmed',
  });
  assert.equal(core.active?.stopping, false);
  assert.equal(core.arbiter.pausedLease, null);
  assert.equal(core.arbiter.lease?.tier, AUTONOMY_TIERS.COGNITIVE_TASK);
  task.resolve({ state: 'ok', effects: 'confirmed', returned: 'resumed-ok' });
  const job2 = await job2Promise;
  assert.equal(job2.state, 'ok');
  assert.equal(job2.returned, 'resumed-ok');
  assert.deepEqual(executed, ['mc.move', 'mc.move', 'mc.use']);

  // VITAL_ESCAPE still cancels active COGNITIVE_TASK immediately.
  task = Promise.withResolvers();
  body.hasActiveHazard = (h) => h === 'lava';
  const write3Started = Promise.withResolvers();
  body.execute = (id, _args, ctx) => {
    executed.push(id);
    if (id === 'mc.dig') {
      write3Started.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('vital_canceled')), { once: true }));
    }
    return { reached: true, effects: 'confirmed' };
  };
  const job3Promise = core.call('run_script', { code: 'work3', request_id: 'vital-cancel' });
  await Promise.resolve();
  const rpc3 = runnerDispatch('mc.dig', { pos: { x: 3, y: 64, z: 0 } }).catch(() => {});
  await write3Started.promise;
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 2,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    hazard: 'lava',
    safeOnly: true,
    args: { to: { x: 4, y: 64, z: 0 }, route: 'safe' },
  });
  await rpc3;
  const job3 = await job3Promise;
  assert.equal(job3.state, 'stopped');
});

test('reflex transition fencing prevents priority inversion, cancels vanished targetId on empty nearbyEntities, forwards isReflex/reflexHazard, and fences run_script pre-start revoke', async (t) => {
  const body = new FakeBodyAdapter();
  const core = new DaemonCore({ body });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const epoch = core.epoch;
  const gen = core.stopLatch.stopGeneration;

  // 1. isReflex and reflexHazard are forwarded to body.execute.
  const capturedCtx = [];
  body.execute = (id, args, ctx) => {
    capturedCtx.push({ id, args, isReflex: ctx.isReflex, reflexHazard: ctx.reflexHazard, targetId: ctx.targetId });
    return { effects: 'confirmed' };
  };
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 1, y: 64, z: 0 }, route: 'safe' },
    hazard: 'fire',
    safeOnly: true,
  });
  assert.equal(capturedCtx[0].isReflex, true);
  assert.equal(capturedCtx[0].reflexHazard, 'fire');

  // 2. Empty nearbyEntities([]) cancels THREAT_RESPONSE with targetId after preemption instead of running stale retreat.
  const idle1Started = Promise.withResolvers();
  const execLog = [];
  body.entities = [];
  body.execute = (id, args, ctx) => {
    execLog.push({ id, args });
    if (id === 'mc.move' && args?.to) {
      idle1Started.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
    }
    return { effects: 'confirmed' };
  };
  const idle1 = core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 1,
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    id: 'mc.move',
    args: { to: { x: 1, y: 64, z: 0 }, range: 1, timeoutMs: 2000 },
  }).catch(() => {});
  await idle1Started.promise;
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 2,
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    id: 'mc.move',
    args: { awayFrom: { x: 5, y: 64, z: 5 }, distance: 8, route: 'safe' },
    targetId: 777,
    safeOnly: true,
  });
  await idle1;
  assert.equal(execLog.some((e) => e.args?.awayFrom), false);

  // 3. Priority inversion guard + resample fence: VITAL_ESCAPE (10) cannot be overwritten by THREAT_RESPONSE (20),
  //    and IDLE_AUTONOMY (60) cannot steal lease during await resampleReflex.
  const idle2Started = Promise.withResolvers();
  const revokeGate = Promise.withResolvers();
  const resampleGate = Promise.withResolvers();
  const resampleEntered = Promise.withResolvers();
  const fencedLog = [];
  body.stopControls = () => revokeGate.promise;
  body.resampleReflex = async () => {
    resampleEntered.resolve();
    await resampleGate.promise;
    return true;
  };
  body.execute = (id, _args, ctx) => {
    fencedLog.push(id);
    if (id === 'mc.move' && _args?.to?.x === 1) {
      idle2Started.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
    }
    return { effects: 'confirmed' };
  };
  const idle2 = core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 3,
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    id: 'mc.move',
    args: { to: { x: 1, y: 64, z: 0 }, range: 1, timeoutMs: 2000 },
  }).catch(() => {});
  await idle2Started.promise;

  // Start THREAT_RESPONSE preemption (pauses on revokeGate).
  const threatRun = core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 4,
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    id: 'mc.move',
    args: { awayFrom: { x: 3, y: 64, z: 0 }, distance: 8, route: 'safe' },
    safeOnly: true,
  });
  // Queue VITAL_ESCAPE (10), then try overwriting it with THREAT_RESPONSE (20) -> VITAL_ESCAPE must win!
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 5,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 8, y: 64, z: 0 }, route: 'safe' },
    hazard: 'lava',
    safeOnly: true,
  });
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 6,
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    id: 'mc.move',
    args: { awayFrom: { x: 4, y: 64, z: 0 }, distance: 8, route: 'safe' },
    safeOnly: true,
  });
  revokeGate.resolve(true);
  await threatRun;
  await idle2;
  assert.deepEqual(fencedLog, ['mc.move', 'mc.move']);

  // Now verify IDLE_AUTONOMY cannot steal lease while THREAT_RESPONSE awaits resampleReflex!
  fencedLog.length = 0;
  body.stopControls = () => true;
  const idle3Started = Promise.withResolvers();
  body.execute = (id, _args, ctx) => {
    fencedLog.push(id);
    if (id === 'mc.move' && _args?.to) {
      idle3Started.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
    }
    return { effects: 'confirmed' };
  };
  const idle3 = core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 7,
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    id: 'mc.move',
    args: { to: { x: 1, y: 64, z: 0 }, range: 1, timeoutMs: 2000 },
  }).catch(() => {});
  await idle3Started.promise;
  const threat2 = core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 8,
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    id: 'mc.move',
    args: { awayFrom: { x: 2, y: 64, z: 0 }, distance: 8, route: 'safe' },
    safeOnly: true,
  });
  await resampleEntered.promise;
  // Lower-tier IDLE_AUTONOMY arrives while THREAT_RESPONSE is awaiting resampleReflex -> must be dropped!
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 9,
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    id: 'mc.move',
    args: { to: { x: 1, y: 64, z: 0 }, range: 1, timeoutMs: 2000 },
  });
  resampleGate.resolve(true);
  await threat2;
  await idle3;
  assert.deepEqual(fencedLog, ['mc.move', 'mc.move']);

  // 4. A new survival reflex runs before the script gets its body lease.
  body.resampleReflex = undefined;
  const idle4Started = Promise.withResolvers();
  const revokeScriptGate = Promise.withResolvers();
  const revokeScriptEntered = Promise.withResolvers();
  const scriptLog = [];
  body.stopControls = () => {
    revokeScriptEntered.resolve();
    return revokeScriptGate.promise;
  };
  body.execute = (id, _args, ctx) => {
    scriptLog.push(id);
    if (id === 'mc.move' && _args?.to?.x === 1) {
      idle4Started.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
    }
    return { effects: 'confirmed' };
  };
  const idle4 = core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 10,
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    id: 'mc.move',
    args: { to: { x: 1, y: 64, z: 0 }, range: 1, timeoutMs: 2000 },
  }).catch(() => {});
  await idle4Started.promise;

  const runScriptCall = core.call('run_script', { code: 'return 1', request_id: 'preempted-prestart' });
  await revokeScriptEntered.promise;
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now() + 11,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 9, y: 64, z: 0 }, route: 'safe' },
    hazard: 'lava',
    safeOnly: true,
  });
  revokeScriptGate.resolve(true);
  assert.equal((await runScriptCall).state,'ok');
  await idle4;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(scriptLog, ['mc.move', 'mc.move']);
});

test('desktopCompact fallback rejects non-zero truncated; stop() returns body_dirty if pending revoke fails', async (t) => {
  const body = new FakeBodyAdapter();
  const core = new DaemonCore({
    body,
    desktopCompact: true,
    runner: {
      start: () => ({
        done: Promise.resolve({
          state: 'ok',
          elapsed_ms: 5,
          api_calls: 0,
          effects: 'confirmed',
          stdout: 'abc',
          stderr: '',
          returned: { large: 'x'.repeat(900) },
          truncated: { stdout_chars: 12, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
        }),
        stop() {},
      }),
    },
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // Missing compactEligible + non-zero truncated must preserve raw returned and truncated.
  const r = await core.call('run_script', { code: 'return 1', request_id: 'trunc-preserve' });
  assert.equal(r.returned.large, 'x'.repeat(900));
  assert.equal(r.truncated.stdout_chars, 12);
  assert.equal('returned_preview' in r, false);

  // stop() while !lease && arbiter.revoking is failing must recheck dirty after waitUntilClear and return body_dirty: true.
  const revokeGate = Promise.withResolvers();
  core.arbiter.revoking = revokeGate.promise;
  const stopCall = core.call('stop');
  await new Promise((r) => setImmediate(r));
  core.arbiter.dirty = true;
  core.arbiter.revoking = null;
  revokeGate.reject(new Error('cleanup failed'));
  const stopRes = await stopCall;
  assert.deepEqual(stopRes, { state: 'stopped', body_dirty: true });
});

test('queued VITAL_ESCAPE survives 4th resample hop, resampleReflex rejection, and chained run_script waiting', async (t) => {
  const body = new FakeBodyAdapter();
  const core = new DaemonCore({ body });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const epoch = core.epoch;
  const gen = core.stopLatch.stopGeneration;

  // 1. VITAL_ESCAPE arriving during the 4th _resampleThreatResponse hop still runs instead of getting stranded.
  let sampleSeq = 100;
  let resampleCalls = 0;
  const hopGates = Array.from({ length: 5 }, () => Promise.withResolvers());
  const hopEntered = Array.from({ length: 5 }, () => Promise.withResolvers());
  const log1 = [];
  body.resampleReflex = async () => {
    const idx = resampleCalls++;
    hopEntered[idx].resolve();
    await hopGates[idx].promise;
    return true;
  };
  body.execute = (id, args, ctx) => {
    log1.push(args?.awayFrom ? 'retreat' : args?.to ? (id === 'mc.move' ? 'move' : id) : id);
    if (id === 'mc.look') {
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
    }
    return { effects: 'confirmed' };
  };

  const idle1 = core.runReflex({
    kind: 'autonomy_proposal', epoch, stopGeneration: gen, sampleAt: ++sampleSeq,
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY, id: 'mc.look', args: { entityId: 7 }, silent: true,
  }).catch(() => {});
  await new Promise((r) => setImmediate(r));

  const threatChain = core.runReflex({
    kind: 'autonomy_proposal', epoch, stopGeneration: gen, sampleAt: ++sampleSeq,
    tier: AUTONOMY_TIERS.THREAT_RESPONSE, id: 'mc.move',
    args: { awayFrom: { x: 1, y: 64, z: 0 }, distance: 8, route: 'safe' }, safeOnly: true,
  });
  for (let h = 0; h < 4; h++) {
    await hopEntered[h].promise;
    await core.runReflex({
      kind: 'autonomy_proposal', epoch, stopGeneration: gen, sampleAt: ++sampleSeq,
      tier: AUTONOMY_TIERS.THREAT_RESPONSE, id: 'mc.move',
      args: { awayFrom: { x: 2 + h, y: 64, z: 0 }, distance: 8, route: 'safe' }, safeOnly: true,
    });
    hopGates[h].resolve();
  }
  await hopEntered[4].promise;
  // During the 4th hop (index 4), enqueue VITAL_ESCAPE!
  await core.runReflex({
    kind: 'autonomy_proposal', epoch, stopGeneration: gen, sampleAt: ++sampleSeq,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE, id: 'mc.move',
    args: { to: { x: 10, y: 64, z: 0 }, route: 'safe' }, hazard: 'lava', safeOnly: true,
  });
  hopGates[4].resolve();
  await threatChain;
  await idle1;
  assert.deepEqual(log1, ['mc.look', 'move']);

  // 2. Queued VITAL_ESCAPE still runs even when body.resampleReflex rejects.
  const log2 = [];
  const rejectGate = Promise.withResolvers();
  const rejectEntered = Promise.withResolvers();
  const idle2Started = Promise.withResolvers();
  body.resampleReflex = async () => {
    rejectEntered.resolve();
    await rejectGate.promise;
    throw new Error('resample boom');
  };
  body.execute = (id, _args, ctx) => {
    log2.push(id);
    if (id === 'mc.look') {
      idle2Started.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
    }
    return { effects: 'confirmed' };
  };
  const idle2 = core.runReflex({
    kind: 'autonomy_proposal', epoch, stopGeneration: gen, sampleAt: ++sampleSeq,
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY, id: 'mc.look', args: { entityId: 7 }, silent: true,
  }).catch(() => {});
  await idle2Started.promise;

  const failingThreat = core.runReflex({
    kind: 'autonomy_proposal', epoch, stopGeneration: gen, sampleAt: ++sampleSeq,
    tier: AUTONOMY_TIERS.THREAT_RESPONSE, id: 'mc.move',
    args: { awayFrom: { x: 1, y: 64, z: 0 }, distance: 8, route: 'safe' }, safeOnly: true,
  });
  await rejectEntered.promise;
  await core.runReflex({
    kind: 'autonomy_proposal', epoch, stopGeneration: gen, sampleAt: ++sampleSeq,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE, id: 'mc.move',
    args: { to: { x: 12, y: 64, z: 0 }, route: 'safe' }, hazard: 'fire', safeOnly: true,
  });
  rejectGate.resolve();
  await assert.rejects(failingThreat, /resample boom/);
  await idle2;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(log2, ['mc.look', 'mc.move']);

  // 3. Concurrent run_script #2 waiting behind run_script #1's pre-start revoke yields with INTERRUPTED when chained VITAL_ESCAPE takes over.
  body.resampleReflex = undefined;
  const revokeGate = Promise.withResolvers();
  const revokeEntered = Promise.withResolvers();
  const idle3Started = Promise.withResolvers();
  const escapeStarted = Promise.withResolvers();
  const escapeGate = Promise.withResolvers();
  const log3 = [];
  body.stopControls = () => {
    revokeEntered.resolve();
    return revokeGate.promise;
  };
  body.execute = async (id, _args, ctx) => {
    log3.push(id);
    if (id === 'mc.look') {
      idle3Started.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
    }
    if (id === 'mc.move') {
      escapeStarted.resolve();
      await escapeGate.promise;
    }
    return { effects: 'confirmed' };
  };

  const idle3 = core.runReflex({
    kind: 'autonomy_proposal', epoch, stopGeneration: gen, sampleAt: ++sampleSeq,
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY, id: 'mc.look', args: { entityId: 7 }, silent: true,
  }).catch(() => {});
  await idle3Started.promise;

  const rs1 = core.call('run_script', { code: 'return 1', request_id: 'rs-chain-1' });
  await revokeEntered.promise;
  const rs2 = core.call('run_script', { code: 'return 2', request_id: 'rs-chain-2' });
  await core.runReflex({
    kind: 'autonomy_proposal', epoch, stopGeneration: gen, sampleAt: ++sampleSeq,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE, id: 'mc.move',
    args: { to: { x: 15, y: 64, z: 0 }, route: 'safe' }, hazard: 'lava', safeOnly: true,
  });
  revokeGate.resolve(true);
  await escapeStarted.promise;
  const replies=await Promise.allSettled([rs1,rs2]);
  assert.equal(replies.every(r=>r.status==='fulfilled'),true);
  const values=replies.map(r=>r.value);
  const reservation=values.find(v=>v?.phase==='waiting_for_body');
  const queuedReply=values.find(v=>v?.state==='queued');
  assert.equal(reservation?.phase,'waiting_for_body');
  assert.equal(queuedReply?.state,'queued');
  assert.equal(queuedReply?.queue_pos,1);
  const job=core.jobs.get(reservation.job_id);
  const queuedJob=core.jobs.get(queuedReply.job_id);
  escapeGate.resolve();
  assert.equal((await job.done).state,'ok');
  assert.equal((await queuedJob.done).state,'ok');
  await idle3;
  assert.deepEqual(log3, ['mc.look', 'mc.move']);
});

test('DaemonCore separates input vs no-input jobs, preserves dual script error denominators, and verifies all 4 prewarm_outcomes', async t => {
  const body = new FakeBodyAdapter();
  const outcomes = ['cold', 'claimed_not_ready', 'ready_hit', 'fallback'];
  let nextOutcomeIdx = 0;
  let scriptTask = null;
  const runner = {
    start(code, rpc) {
      scriptTask = Promise.withResolvers();
      const outcome = outcomes[nextOutcomeIdx++];
      return {
        done: (async () => {
          if (code === 'sync-start-fail') throw new Error('unexpected');
          if (code === 'run-input') {
            await rpc('mc.use', { via: 'block', aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'oak_planks' } });
            return { state: 'ok', effects: 'confirmed', phases: { prewarm_outcome: outcome } };
          }
          if (code === 'run-readonly') {
            await rpc('mc.observe', { what: 'state' });
            return { state: 'ok', effects: 'confirmed', phases: { prewarm_outcome: outcome } };
          }
          if (code === 'run-mid-error') {
            return { state: 'error', error: { code: 'TIMEOUT', message: 'mid-run fail' }, effects: 'unknown', phases: { prewarm_outcome: outcome } };
          }
          if (code === 'run-reject') {
            return await scriptTask.promise;
          }
          return { state: 'ok', effects: 'confirmed', phases: { prewarm_outcome: outcome } };
        })(),
        stop() {
          scriptTask?.resolve({ state: 'stopped', effects: 'confirmed', phases: { prewarm_outcome: outcome } });
        },
      };
    },
  };

  body.execute = async (id, _args, ctx) => {
    if (id === 'mc.use') ctx.markFirstInput?.();
    return { effects: 'confirmed' };
  };

  const core = new DaemonCore({ body, runner, syncWaitMs: 500 });
  t.after(() => core.close());

  // 1. Pre-lease error when offline -> errored_calls=1, jobs_total=0.
  await assert.rejects(core.call('run_script', { code: 'return 1', request_id: 'pre-offline' }), { code: 'NOT_CONNECTED' });
  let snap = core.metricsSnapshot().smoothness;
  assert.equal(snap.tools.run_script.errors, 1);
  assert.equal(snap.scripts.errored_calls, 1);
  assert.equal(snap.scripts.jobs_total, 0);

  await core.call('connect', { profile: 'local' });

  // 2. Pre-lease BAD_ARGUMENT error -> errored_calls=2, jobs_total=0.
  await assert.rejects(core.call('run_script', { code: '', request_id: 'pre-bad' }), { code: 'BAD_ARGUMENT' });

  // 3. Read-only job (no physical input) -> no_input_jobs=1, lease_to_first_input_ms.calls=0, prewarm cold.
  const ro = await core.call('run_script', { code: 'run-readonly', request_id: 'ro-1' });
  assert.equal(ro.state, 'ok');
  snap = core.metricsSnapshot().smoothness;
  assert.equal(snap.body_timeline.no_input_jobs, 1);
  assert.equal(snap.body_timeline.jobs_with_input, 0);
  assert.equal(snap.body_timeline.lease_to_first_input_ms.calls, 0);

  // 4. Input-producing job -> jobs_with_input=1, lease_to_first_input_ms.calls=1, prewarm claimed_not_ready.
  const inp = await core.call('run_script', { code: 'run-input', request_id: 'inp-1' });
  assert.equal(inp.state, 'ok');
  snap = core.metricsSnapshot().smoothness;
  assert.equal(snap.body_timeline.jobs_with_input, 1);
  assert.equal(snap.body_timeline.no_input_jobs, 1);
  assert.equal(snap.body_timeline.lease_to_first_input_ms.calls, 1);

  // 5. Mid-run job error (returns state: 'error') -> jobs_total increments AND errored_calls increments, no_input_jobs increments.
  const midErr = await core.call('run_script', { code: 'run-mid-error', request_id: 'mid-err-1' });
  assert.equal(midErr.state, 'error');
  // Replaying same request_id must not double-count errored_calls.
  const replayErr = await core.call('run_script', { code: 'run-mid-error', request_id: 'mid-err-1' });
  assert.equal(replayErr.job_id, midErr.job_id);

  // 6. Transport abort mid-run + background rejection with phases.prewarm_outcome='fallback' must count errored_calls once and record no_input_jobs.
  const ac = new AbortController();
  const abortCall = core.call('run_script', { code: 'run-reject', request_id: 'abort-reject' }, { signal: ac.signal });
  await new Promise((r) => setImmediate(r));
  const bgDone = core.active.done;
  ac.abort();
  await assert.rejects(abortCall, { code: 'INTERRUPTED' });
  const errWithPhases = new Error('runner crash');
  errWithPhases.phases = { prewarm_outcome: outcomes[3] };
  scriptTask.reject(errWithPhases);
  await bgDone;

  // 7. Synchronous runner.start failure -> errored_calls increments, jobs_total unchanged.
  const origStart = runner.start;
  runner.start = () => { throw new ContractError(E.INTERNAL_ERROR, 'fork failed'); };
  await assert.rejects(core.call('run_script', { code: 'sync-start-fail', request_id: 'sync-fork-fail' }), { code: E.INTERNAL_ERROR });
  runner.start = origStart;

  snap = core.metricsSnapshot().smoothness;
  assert.equal(snap.scripts.jobs_total, 4);
  assert.equal(snap.scripts.errored_calls, 5); // pre-offline + pre-bad + mid-err-1 + abort-reject + sync-fork-fail
  assert.equal(snap.tools.run_script.errors, 4); // pre-offline + pre-bad + abort-reject + sync-fork-fail
  assert.equal(snap.body_timeline.jobs_with_input, 1);
  assert.equal(snap.body_timeline.no_input_jobs, 3);
  assert.equal(snap.body_timeline.lease_to_first_input_ms.calls, 1);
  assert.deepEqual(snap.prewarm_outcomes, {
    ready_hit: 1,
    claimed_not_ready: 1,
    cold: 1,
    fallback: 1,
  });

  // Real ScriptRunner smoke: verify prewarm_outcomes matches actual jobs_total without errors.
  const realCore = new DaemonCore({ body: new FakeBodyAdapter() });
  t.after(() => realCore.close());
  await realCore.call('connect', { profile: 'local' });
  await realCore.call('run_script', { code: 'return 1;', request_id: 'real-1' });
  await realCore.call('run_script', { code: 'return 2;', request_id: 'real-2' });
  const realSnap = realCore.metricsSnapshot().smoothness;
  const totalPrewarm = Object.values(realSnap.prewarm_outcomes).reduce((a, b) => a + b, 0);
  assert.equal(totalPrewarm, 2);
  assert.equal(realSnap.prewarm_outcomes.cold >= 1, true);
  assert.equal(realSnap.body_timeline.no_input_jobs, 2);
});

test('handover_gap_ms rejects errored, canceled, reflex-interrupted, and failed-acquisition handovers', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const body = new FakeBodyAdapter();
  let mode = 'ok';
  let task;
  const runner = {
    start() {
      if (mode === 'throw_start') throw new Error('runner start boom');
      task = Promise.withResolvers();
      return {
        done: task.promise,
        stop: () => task.resolve({ state: 'stopped', effects: 'confirmed' }),
      };
    },
  };
  const core = new DaemonCore({ body, runner });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // 1. Job ending in error must NOT enter handover or record handover_gap_ms on next job.
  const jErr = core.call('run_script', { code: 'a', request_id: 'h-err' });
  await new Promise((r) => setImmediate(r));
  task.resolve({ state: 'error', error: { code: 'TIMEOUT', message: 'fail' }, effects: 'unknown' });
  assert.equal((await jErr).state, 'error');
  assert.equal(core.handoverSince, null);
  now += 50;
  const jAfterErr = core.call('run_script', { code: 'b', request_id: 'h-after-err' });
  await new Promise((r) => setImmediate(r));
  task.resolve({ state: 'ok', effects: 'confirmed' });
  assert.equal((await jAfterErr).state, 'ok');
  assert.equal(core.metricsSnapshot().smoothness.handover_gap_ms.calls, 0);
  // jAfterErr finished cleanly -> handoverSince IS now set.
  assert.notEqual(core.handoverSince, null);

  // 2. Failed runner.start during handover must NOT record handover_gap_ms AND must clear handoverSince so retry doesn't record stale gap.
  now += 25;
  mode = 'throw_start';
  await assert.rejects(core.call('run_script', { code: 'c', request_id: 'h-fail-start' }), /runner start boom/);
  assert.equal(core.metricsSnapshot().smoothness.handover_gap_ms.calls, 0);
  assert.equal(core.handoverSince, null);
  mode = 'ok';
  now += 30;
  const jRetry = core.call('run_script', { code: 'c', request_id: 'h-retry-after-fail' });
  await new Promise((r) => setImmediate(r));
  task.resolve({ state: 'ok', effects: 'confirmed' });
  await jRetry;
  assert.equal(core.metricsSnapshot().smoothness.handover_gap_ms.calls, 0);

  // 3. Canceled/stopped job via cancel() must NOT enter handover (jRetry -> jCancel was clean handover #1; jCancel -> jAfterCancel must NOT add #2).
  const jCancel = core.call('run_script', { code: 'd', request_id: 'h-cancel' });
  await new Promise((r) => setImmediate(r));
  await core.cancel(core.active);
  assert.equal((await jCancel).state, 'stopped');
  assert.equal(core.handoverSince, null);
  const callsAfterCancel = core.metricsSnapshot().smoothness.handover_gap_ms.calls;
  assert.equal(callsAfterCancel, 1);
  now += 40;
  const jAfterCancel = core.call('run_script', { code: 'e', request_id: 'h-after-cancel' });
  await new Promise((r) => setImmediate(r));
  task.resolve({ state: 'ok', effects: 'confirmed' });
  await jAfterCancel;
  assert.equal(core.metricsSnapshot().smoothness.handover_gap_ms.calls, callsAfterCancel);

  // 4. Clean handover -> reflex preempts body -> must NOT record handover_gap_ms on next run_script.
  const reflexStarted = Promise.withResolvers();
  const reflexGate = Promise.withResolvers();
  body.execute = async () => {
    reflexStarted.resolve();
    await reflexGate.promise;
    return { effects: 'confirmed' };
  };
  const reflexTask = core.runReflex({
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    id: 'mc.move',
    args: { to: { x: 1, y: 64, z: 0 }, range: 1 },
  });
  await reflexStarted.promise;
  assert.equal(core.handoverSince, null);
  reflexGate.resolve();
  await reflexTask;
  now += 15;
  const jAfterReflex = core.call('run_script', { code: 'f', request_id: 'h-after-reflex' });
  await new Promise((r) => setImmediate(r));
  task.resolve({ state: 'ok', effects: 'confirmed' });
  await jAfterReflex;
  assert.equal(core.metricsSnapshot().smoothness.handover_gap_ms.calls, callsAfterCancel);

  // 5. Clean handover -> clean uninterrupted resumed job DOES record exact handover_gap_ms.
  now += 19;
  const jClean = core.call('run_script', { code: 'g', request_id: 'h-clean' });
  await new Promise((r) => setImmediate(r));
  task.resolve({ state: 'ok', effects: 'confirmed' });
  await jClean;
  const gap = core.metricsSnapshot().smoothness.handover_gap_ms;
  assert.equal(gap.calls, callsAfterCancel + 1);
  assert.equal(gap.max_ms, 19);
});

test('DaemonCore binds fall-water arbiter on boot and keeps fallWaterReflex off unless profileMeta opts in', async (t) => {
  const bindings = [], policies = [];
  const makeBody = () => {
    const b = new FakeBodyAdapter();
    b.bindFallWaterArbiter = (arbiter, stopLatch) => bindings.push({ arbiter, stopLatch });
    b.setAutonomyPolicy = p => policies.push(p);
    return b;
  };
  const c1 = new DaemonCore({ body: makeBody(), profileMeta: new Map([['local', { name: 'local', autoDefend: true }]]) });
  t.after(() => c1.close());
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].arbiter, c1.arbiter);
  assert.equal(bindings[0].stopLatch, c1.stopLatch);
  await c1.call('connect', { profile: 'local' });
  assert.equal(policies[0].fallWaterReflex, undefined);

  const c2 = new DaemonCore({ body: makeBody(), profileMeta: new Map([['local', { name: 'local', autoDefend: true, fallWaterReflex: true }]]) });
  t.after(() => c2.close());
  await c2.call('connect', { profile: 'local' });
  assert.deepEqual(policies[1], { autoDefend: true, fallWaterReflex: true,home:null,defensiveEditAllowance:0 });
});

test('V4-5: bidirectional fatal hazard verification, post-stop fencing, and thrown reflex outcome feedback drive exit backoff', async (t) => {
  const body = new FakeBodyAdapter();
  const recordedAutonomy = [];
  let activeHazard = 'drowning';
  let resampleMode = 'clear';
  const resamplePhases = [];
  body.hasActiveHazard = (h) => activeHazard === h;
  body.resampleReflex = async (intent, ctx) => {
    resamplePhases.push({ phase: ctx?.phase ?? null, hazard: intent.hazard, tier: intent.tier });
    if (resampleMode === 'clear') return null;
    if (resampleMode === 'upgrade_to_lava') {
      activeHazard = 'lava';
      return {
        kind: 'autonomy_proposal',
        epoch: ctx.epoch,
        stopGeneration: ctx.stopGeneration,
        sampleAt: Date.now(),
        tier: AUTONOMY_TIERS.VITAL_ESCAPE,
        id: 'mc.move',
        args: { to: { x: 11, y: 64, z: 0 }, route: 'safe' },
        hazard: 'lava',
        safeOnly: true,
        regionKey: '0,16,0',
        exitKey: '11,64,0',
        stateSig: 'rev:1:flow:0',
      };
    }
    if (resampleMode === 'stale_pre_stop') {
      return {
        kind: 'autonomy_proposal',
        epoch: ctx.epoch,
        // Omit stopGeneration so pre-stop intent cannot borrow post-stop generation.
        sampleAt: Date.now(),
        tier: AUTONOMY_TIERS.VITAL_ESCAPE,
        id: 'mc.move',
        args: { to: { x: 12, y: 64, z: 0 }, route: 'safe' },
        hazard: 'lava',
        safeOnly: true,
      };
    }
    return intent;
  };

  let runnerTask = Promise.withResolvers();
  let runnerDispatch;
  const runner = {
    start: (_code, dispatch) => {
      runnerDispatch = dispatch;
      return {
        done: runnerTask.promise,
        stop: () => runnerTask.resolve({ state: 'stopped', effects: 'confirmed' }),
      };
    },
  };
  const core = new DaemonCore({ body, runner, syncWaitMs: 5000 });
  const record=core.reflex.recordReflexOutcome.bind(core.reflex);
  core.reflex.recordReflexOutcome=entry=>{recordedAutonomy.push(entry); return record(entry);};
  t.after(async () => {
    runnerTask.resolve({ state: 'ok', effects: 'confirmed' });
    await core.close();
  });
  await core.call('connect', { profile: 'local' });

  const epoch = core.epoch;
  let gen = core.stopLatch.stopGeneration;

  // 1. Pre-revoke verification: if fatal hazard already cleared before revoke, foreground script is NOT cancelled.
  const write1Started = Promise.withResolvers();
  const write1Gate = Promise.withResolvers();
  const executed = [];
  body.execute = async (id, args) => {
    executed.push({ id, args });
    if (id === 'mc.move' && args.to?.x === 1) {
      write1Started.resolve();
      await write1Gate.promise;
    }
    return { effects: 'confirmed' };
  };
  const job1Call = core.call('run_script', { code: 'fg1', request_id: 'fg-keep' });
  await new Promise((r) => setImmediate(r));
  const rpc1 = runnerDispatch('mc.move', { to: { x: 1, y: 64, z: 0 } });
  await write1Started.promise;

  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 5, y: 64, z: 0 }, route: 'safe' },
    hazard: 'drowning',
    safeOnly: true,
  });
  assert.equal(core.active.stopping, false);
  assert.equal(resamplePhases.at(-1).phase, 'pre_revoke');
  write1Gate.resolve();
  await rpc1;
  runnerTask.resolve({ state: 'ok', effects: 'confirmed' });
  assert.equal((await job1Call).state, 'ok');

  // 2. Post-handover verification: pre_revoke sees drowning, during handover hazard switches to lava -> runs lava escape!
  runnerTask = Promise.withResolvers();
  const write2Started = Promise.withResolvers();
  const revokeHold = Promise.withResolvers();
  const revokeEntered = Promise.withResolvers();
  body.stopControls = () => {
    revokeEntered.resolve();
    return revokeHold.promise;
  };
  body.execute = async (id, args, ctx) => {
    executed.push({ id, args });
    if (id === 'mc.move' && args.to?.x === 2) {
      write2Started.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
    }
    return { effects: 'confirmed' };
  };
  const job2Call = core.call('run_script', { code: 'fg2', request_id: 'fg-switch' });
  await new Promise((r) => setImmediate(r));
  const rpc2 = runnerDispatch('mc.move', { to: { x: 2, y: 64, z: 0 } }).catch(() => {});
  await write2Started.promise;

  resampleMode = 'keep';
  const reflexSwitch = core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 6, y: 64, z: 0 }, route: 'safe' },
    hazard: 'drowning',
    safeOnly: true,
    regionKey: '0,16,0',
    exitKey: '6,64,0',
    stateSig: 'rev:1:flow:0',
  });
  await revokeEntered.promise;
  resampleMode = 'upgrade_to_lava';
  revokeHold.resolve(true);
  await Promise.all([reflexSwitch, rpc2, job2Call]);
  assert.equal(executed.at(-1).args.to.x, 11);
  assert.ok(resamplePhases.some((p) => p.phase === 'pre_revoke') && resamplePhases.some((p) => p.phase === 'post_handover'));

  // 3. Thrown reflex execution feeds unified outcome payload to body.autonomy & reflexScheduler and arms exit backoff.
  body.stopControls = () => true;
  resampleMode = 'keep';
  activeHazard = 'drowning';
  let drownAttempts = 0;
  body.execute = async (id, args) => {
    if (id === 'mc.move') {
      drownAttempts++;
      if (args.to?.x === 20) {
        throw new ContractError(E.NO_PATH, 'drown exit blocked');
      }
    }
    return { effects: 'confirmed' };
  };
  await assert.rejects(
    core.runReflex({
      kind: 'autonomy_proposal',
      epoch,
      stopGeneration: gen,
      sampleAt: Date.now(),
      tier: AUTONOMY_TIERS.VITAL_ESCAPE,
      id: 'mc.move',
      args: { to: { x: 20, y: 64, z: 0 }, route: 'safe' },
      hazard: 'drowning',
      safeOnly: true,
      regionKey: '0,16,0',
      exitKey: '20,64,0',
      stateSig: 'rev:5:flow:0',
    }),
    { code: 'NO_PATH' }
  );
  const lastOutcome = recordedAutonomy.at(-1);
  assert.equal(lastOutcome.action, 'mc.move');
  assert.equal(lastOutcome.id, 'mc.move');
  assert.equal(lastOutcome.tier, AUTONOMY_TIERS.VITAL_ESCAPE);
  assert.equal(lastOutcome.threw, true);
  assert.equal(lastOutcome.hazard, 'drowning');
  assert.equal(lastOutcome.exitKey, '20,64,0');
  assert.equal(lastOutcome.regionKey, '0,16,0');
  assert.equal(lastOutcome.stateSig, 'rev:5:flow:0');
  assert.equal(lastOutcome.epoch, epoch);
  assert.equal(lastOutcome.stopGeneration, gen);
  assert.equal(typeof lastOutcome.now, 'number');

  // Same failed drowning exit & stateSig is suppressed; new exit, changed stateSig, or switched hazard runs immediately.
  const callsBeforeSuppressed = drownAttempts;
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 20, y: 64, z: 0 }, route: 'safe' },
    hazard: 'drowning',
    safeOnly: true,
    regionKey: '0,16,0',
    exitKey: '20,64,0',
    stateSig: 'rev:5:flow:0',
  });
  assert.equal(drownAttempts, callsBeforeSuppressed);
  assert.equal(core.metricsSnapshot().smoothness.reflex.backoff_suppressions, 1);
  assert.equal(core.metricsSnapshot().smoothness.reflex.threw, 1);

  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 21, y: 64, z: 0 }, route: 'safe' },
    hazard: 'drowning',
    safeOnly: true,
    regionKey: '0,16,0',
    exitKey: '21,64,0',
    stateSig: 'rev:5:flow:0',
  });
  assert.equal(drownAttempts, callsBeforeSuppressed + 1);

  // 4. stop() during handover fences stale pre-stop observation; only fresh post-stop fatal escape runs.
  const stopRevokeGate = Promise.withResolvers();
  const stopRevokeEntered = Promise.withResolvers();
  body.stopControls = () => {
    stopRevokeEntered.resolve();
    return stopRevokeGate.promise;
  };
  let postStopCalls = 0;
  body.execute = async () => {
    postStopCalls++;
    return { effects: 'confirmed' };
  };
  activeHazard = 'lava';
  resampleMode = 'stale_pre_stop';
  core.arbiter.acquire('idle-hold', epoch, AUTONOMY_TIERS.IDLE_AUTONOMY).priority = 'idle';
  const preStopEsc = core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 12, y: 64, z: 0 }, route: 'safe' },
    hazard: 'lava',
    safeOnly: true,
  });
  await stopRevokeEntered.promise;
  const stopCall = core.call('stop');
  stopRevokeGate.resolve(true);
  await Promise.all([stopCall, preStopEsc]);
  assert.equal(postStopCalls, 0);

  // Fresh post-stop fatal escape runs cleanly.
  body.stopControls = () => true;
  resampleMode = 'keep';
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: core.stopLatch.haltedAt + 5,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 13, y: 64, z: 0 }, route: 'safe' },
    hazard: 'lava',
    safeOnly: true,
  });
  assert.equal(postStopCalls, 1);
});

test('status and runtime replies expose the scoped death hint and the configured home fallback',async t=>{
  const body=new FakeBodyAdapter();
  const baseAnchor={ x:7,y:64,z:-4,dimension:'overworld',radius:24 };
  const home={ x:2,y:65,z:3,dimension:'overworld' };
  const core=new DaemonCore({body,profiles:new Map([['base',{baseAnchor}],['home',{baseAnchor,home}]]),
    desktopCompact:true});
  t.after(()=>core.close());
  const snapshot=body.snapshot.bind(body);
  const lastDeathHint={ pos:{ x:9,y:68,z:-11 },dimension:'the_nether',at:200,source:'respawn_packet',hintOnly:true };
  let hasDeathHint=false;
  body.snapshot=()=>({...snapshot(),...(hasDeathHint && { lastDeathHint })});

  const connected=await core.call('connect',{profile:'base'});
  assert.equal(connected.home,null);
  assert.deepEqual(connected.baseAnchor,baseAnchor);
  assert.equal(connected.lastDeathHint,undefined);
  hasDeathHint=true;
  const status=await core.call('status');
  assert.deepEqual(status.lastDeathHint,lastDeathHint);
  const page=await core.call('get_events',{wait_s:0});
  assert.match(page.runtime_state,/<runtime_state /);
  assert.deepEqual(page.baseAnchor,baseAnchor);
  assert.deepEqual(page.lastDeathHint,lastDeathHint);
  const job=await core.call('run_script',{ request_id:'observe-hints',
    code:"const s=await mc.observe({what:'state'}); return {baseAnchor:s.baseAnchor,lastDeathHint:s.lastDeathHint};" });
  assert.deepEqual(job.returned,{baseAnchor,lastDeathHint});
  assert.deepEqual(job.lastDeathHint,lastDeathHint);
  assert.deepEqual(job.baseAnchor,baseAnchor);

  const offline=await core.call('disconnect');
  assert.equal(offline.lastDeathHint,undefined);
  hasDeathHint=false;
  const withHome=await core.call('connect',{profile:'home'});
  assert.deepEqual(withHome.home,home);
  assert.equal(withHome.baseAnchor,undefined);
  assert.equal((await core.call('get_events',{wait_s:0})).baseAnchor,undefined);
});

test('V4-5: anchor lifecycle (baseAnchor/workAnchor), profile allowAutoDrop/keepItems forwarding, return cancellation, and compact job progress', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { oak_planks: 8 } });
  const autonomyPolicies = [];
  const capturedExecCtx = [];
  body.setAutonomyPolicy = (p) => autonomyPolicies.push(p);
  const origExec = body.execute.bind(body);
  body.execute = async (id, args, ctx) => {
    capturedExecCtx.push({ id, allowAutoDrop: ctx.allowAutoDrop, keepItems: ctx.keepItems });
    if (id === 'mc.use' && args?.via === 'block') {
      return { status: 'ok', confirmed: 1, workAnchor: { x: 30, y: 64, z: 10 }, effects: 'confirmed' };
    }
    if (id === 'mc.move') {
      return { status: 'ok', obtained: 1, source: 'idle_pickup', effects: 'confirmed' };
    }
    return origExec(id, args, ctx);
  };

  const profileMeta = new Map([
    ['alpha', {
      name: 'alpha',
      autoDefend: true,
      allowAutoDrop: false,
      keepItems: ['torch', 'water_bucket'],
      baseAnchor: { x: 100, y: 64, z: -40, dimension: 'overworld', radius: 24 },
    }],
    ['beta', {
      name: 'beta',
      autoDefend: false,
      allowAutoDrop: true,
      keepItems: ['bread'],
      baseAnchor: null,
    }],
  ]);

  const core = new DaemonCore({ body, profiles: ['alpha', 'beta'], profileMeta });
  t.after(() => core.close());

  // 1. connect loads baseAnchor and forwards allowAutoDrop/keepItems to autonomy policy and job context.
  await core.call('connect', { profile: 'alpha' });
  assert.deepEqual(core.reflex.getAnchor('base').pos, { x: 100, y: 64, z: -40 });
  assert.equal(autonomyPolicies.at(-1).allowAutoDrop, false);
  assert.deepEqual(autonomyPolicies.at(-1).keepItems, ['torch', 'water_bucket']);

  const job1 = await core.call('run_script', {
    request_id: 'v4-anchor-1',
    code: 'await mc.use({ via: "block", aim: { pos: { x: 30, y: 63, z: 10 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: "oak_planks" } }); return true;',
  });
  assert.equal(job1.state, 'ok');
  assert.equal(capturedExecCtx[0].allowAutoDrop, false);
  assert.deepEqual(capturedExecCtx[0].keepItems, ['torch', 'water_bucket']);
  assert.deepEqual(core.reflex.getAnchor('work').pos, { x: 30, y: 64, z: 10 });
  assert.equal(core.reflex.resolveActiveLeash({ profile: 'alpha', dimension: 'overworld', epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration }).kind, 'work');

  // IDLE_AUTONOMY pickup reflex does NOT overwrite workAnchor.
  await core.runReflex({
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    id: 'mc.move',
    args: { to: { x: 1, y: 64, z: 0 }, range: 2 },
  });
  assert.deepEqual(core.reflex.getAnchor('work').pos, { x: 30, y: 64, z: 10 });

  // Starting a new read-only cognitive task clears old workAnchor and does NOT set a new one.
  await core.call('run_script', {
    request_id: 'v4-observe-clears-work',
    code: 'await mc.observe({ what: "state" }); return true;',
  });
  assert.equal(core.reflex.getAnchor('work'), null);

  // 2. Armed-only return intent (inProgress: false) does NOT emit false cancelled metric; triggered return (inProgress: true) DOES.
  await core.call('run_script', {
    request_id: 'v4-anchor-2',
    code: 'await mc.use({ via: "block", aim: { pos: { x: 30, y: 63, z: 10 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: "oak_planks" } }); return true;',
  });
  assert.ok(core.reflex.getAnchor('work'));
  const tArm = Date.now();
  core.reflex.stack.evaluatePostThreatReturn({
    pos: { x: 50, y: 64, z: 10 },
    sampleAt: tArm,
    inThreat: true,
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    profile: 'alpha',
    dimension: 'overworld',
  });
  assert.equal(core.reflex.stack._returnIntent?.inProgress, false);
  await core.call('stop');
  assert.equal(core.reflex.stack._returnIntent, null);
  assert.equal(core.reflex.getAnchor('work'), null);
  assert.equal(core.metricsSnapshot().smoothness.reflex.leash_returns.cancelled, 0);

  // Trigger inProgress: true after stableWindowMs, then verify stop() cancels and records cancelled = 1.
  await core.call('run_script', {
    request_id: 'v4-anchor-2b',
    code: 'await mc.use({ via: "block", aim: { pos: { x: 30, y: 63, z: 10 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: "oak_planks" } }); return true;',
  });
  core.reflex.stack.evaluatePostThreatReturn({
    pos: { x: 50, y: 64, z: 10 },
    sampleAt: tArm + 10,
    inThreat: true,
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    profile: 'alpha',
    dimension: 'overworld',
  });
  const returnProp = core.reflex.stack.evaluatePostThreatReturn({
    pos: { x: 50, y: 64, z: 10 },
    sampleAt: tArm + 2000,
    inThreat: false,
    threatClearedAt: tArm + 10,
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    profile: 'alpha',
    dimension: 'overworld',
  });
  assert.equal(returnProp?.ruleId, 'post_threat_return');
  assert.equal(core.reflex.stack._returnIntent?.inProgress, true);
  await core.call('stop');
  assert.equal(core.reflex.stack._returnIntent, null);
  assert.equal(core.metricsSnapshot().smoothness.reflex.leash_returns.cancelled, 1);
  assert.equal(core.metricsSnapshot().smoothness.reflex.leash_returns.cancel_reasons.stop, 1);

  // Dimension change and death clear workAnchor & returnIntent; baseAnchor matches dimension scope.
  await core.call('run_script', {
    request_id: 'v4-anchor-3',
    code: 'await mc.use({ via: "block", aim: { pos: { x: 30, y: 63, z: 10 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: "oak_planks" } }); return true;',
  });
  body.emit('lifecycle', { epoch: core.epoch, type: 'dimension', dimension: 'the_nether' });
  await new Promise((r) => setImmediate(r));
  assert.equal(core.reflex.getAnchor('work'), null);
  assert.equal(core.reflex.resolveActiveLeash({ profile: 'alpha', dimension: 'the_nether', epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration }), null);

  // Switching profile clears alpha baseAnchor and loads beta (null).
  await core.call('disconnect');
  assert.equal(core.reflex.getAnchor('base'), null);
  await core.call('connect', { profile: 'beta' });
  assert.equal(core.reflex.getAnchor('base'), null);
  assert.equal(autonomyPolicies.at(-1).allowAutoDrop, true);
  assert.deepEqual(autonomyPolicies.at(-1).keepItems, ['bread']);

  // 3. Long partial job keeps single job_finished event, request_id recovery, and structured body_progress.
  body.execute = async (id, args) => {
    if (id === 'mc.use' && args?.via === 'block') {
      const x = args.aim.pos.x;
      if (x === 2) throw new ContractError(E.NO_PATH, 'blocked cell', { details: { pos: { x: 2, y: 64, z: 0 }, remaining: 3 } });
      return { status: 'ok', confirmed: 1, confirmedBlocks: 1, effects: 'confirmed' };
    }
    return origExec(id, args, {});
  };
  const after = core.events.seq;
  const partialRes = await core.call('run_script', {
    request_id: 'long-partial-1',
    code: `
      await mc.use({ via: 'block', aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'oak_planks' } });
      try { await mc.use({ via: 'block', aim: { pos: { x: 2, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'oak_planks' } }); } catch {}
      return { ok: false };
    `,
  });
  assert.equal(partialRes.effects, 'partial');
  assert.equal(partialRes.body_progress.confirmed.confirmed, 1);
  assert.equal(partialRes.body_progress.remaining, 3);
  assert.equal(partialRes.body_progress.first_blocker.code, 'NO_PATH');
  const recovered = await core.call('run_script', {
    request_id: 'long-partial-1',
    code: `
      await mc.use({ via: 'block', aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'oak_planks' } });
      try { await mc.use({ via: 'block', aim: { pos: { x: 2, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'oak_planks' } }); } catch {}
      return { ok: false };
    `,
  });
  assert.equal(recovered.job_id, partialRes.job_id);
  const finishedEvents = core.events.read(after).events.filter((e) => e.type === 'job_finished');
  assert.equal(finishedEvents.length, 1);
  assert.ok(core.metricsSnapshot().smoothness.progress_reports.jobs_with_progress >= 1);
});

test('VITAL_ESCAPE backed off with no viable alternate does not cancel/revoke active COGNITIVE_TASK lease, while non-backed-off alternate switches and preempts', async (t) => {
  const body = new FakeBodyAdapter();
  body.hasActiveHazard = (h) => h === 'drowning';
  let stopControlsCalls = 0;
  body.stopControls = () => {
    stopControlsCalls++;
    return true;
  };
  let runnerTask = Promise.withResolvers();
  let runnerDispatch;
  const runner = {
    start: (_code, dispatch) => {
      runnerDispatch = dispatch;
      return {
        done: runnerTask.promise,
        stop: () => runnerTask.resolve({ state: 'stopped', effects: 'confirmed' }),
      };
    },
  };
  const core = new DaemonCore({ body, runner, syncWaitMs: 5000 });
  t.after(async () => {
    runnerTask.resolve({ state: 'ok', effects: 'confirmed' });
    await core.close();
  });
  await core.call('connect', { profile: 'local' });

  const epoch = core.epoch;
  const gen = core.stopLatch.stopGeneration;
  const now = Date.now();
  // Arm backoff for exit 20,64,0 in region 0,16,0.
  core.reflex.recordReflexOutcome({
    action: 'mc.move',
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    threw: true,
    reason: 'swim_stalled',
    hazard: 'drowning',
    regionKey: '0,16,0',
    exitKey: '20,64,0',
    stateSig: 'rev:5:flow:0',
    now,
    epoch,
    stopGeneration: gen,
  });

  const fgStarted = Promise.withResolvers();
  const fgRelease = Promise.withResolvers();
  const executed = [];
  body.execute = async (id, args) => {
    executed.push({ id, args });
    if (id === 'mc.move' && args.to?.x === 1) {
      fgStarted.resolve();
      await fgRelease.promise;
    }
    return { effects: 'confirmed' };
  };

  const fgCall = core.call('run_script', { code: 'fg-keep', request_id: 'vital-backoff-fg' });
  await new Promise((r) => setImmediate(r));
  const fgLease = core.arbiter.lease;
  const fgRpc = runnerDispatch('mc.move', { to: { x: 1, y: 64, z: 0 } });
  await fgStarted.promise;

  // Backed-off VITAL_ESCAPE with no alternate (and also when alternate is identical/backed off) MUST NOT cancel/revoke fg lease.
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: now + 50,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 20, y: 64, z: 0 }, route: 'safe' },
    hazard: 'drowning',
    safeOnly: true,
    regionKey: '0,16,0',
    exitKey: '20,64,0',
    stateSig: 'rev:5:flow:0',
    alternateExits: [{ pos: { x: 20, y: 64, z: 0 }, exitKey: '20,64,0', regionKey: '0,16,0', stateSig: 'rev:5:flow:0' }],
  });

  assert.equal(core.active.stopping, false);
  assert.equal(core.arbiter.lease, fgLease);
  assert.equal(fgLease.signal.aborted, false);
  assert.equal(stopControlsCalls, 0);
  assert.equal(core.metricsSnapshot().smoothness.reflex.backoff_suppressions, 1);

  fgRelease.resolve();
  await fgRpc;
  runnerTask.resolve({ state: 'ok', effects: 'confirmed' });
  assert.equal((await fgCall).state, 'ok');

  // If a non-backed-off alternateExit exists, VITAL_ESCAPE switches to it and preempts the new foreground lease.
  runnerTask = Promise.withResolvers();
  const fg2Started = Promise.withResolvers();
  body.execute = async (id, args, ctx) => {
    executed.push({ id, args });
    if (id === 'mc.move' && args.to?.x === 2) {
      fg2Started.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
    }
    return { effects: 'confirmed' };
  };
  const fg2Call = core.call('run_script', { code: 'fg-alt', request_id: 'vital-backoff-alt' });
  await new Promise((r) => setImmediate(r));
  const fg2Rpc = runnerDispatch('mc.move', { to: { x: 2, y: 64, z: 0 } }).catch(() => {});
  await fg2Started.promise;

  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch,
    stopGeneration: gen,
    sampleAt: now + 100,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 20, y: 64, z: 0 }, route: 'safe' },
    hazard: 'drowning',
    safeOnly: true,
    regionKey: '0,16,0',
    exitKey: '20,64,0',
    stateSig: 'rev:5:flow:0',
    alternateExits: [{ pos: { x: 22, y: 64, z: 0 }, exitKey: '22,64,0', regionKey: '0,16,0', stateSig: 'rev:5:flow:0' }],
  });
  await Promise.all([fg2Rpc, fg2Call]);
  assert.equal(executed.at(-1).args.to.x, 22);
});

test('DaemonCore._resampleThreatResponse fallback injects awayFrom (never from)', async (t) => {
  const body = new FakeBodyAdapter();
  body.resampleReflex = undefined;
  body.nearbyEntities = () => [{ id: 14, name: 'creeper', pos: { x: 5, y: 64, z: 2 } }];
  const core = new DaemonCore({ body });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const resampled = await core._resampleThreatResponse({
    id: 'mc.move',
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    targetId: 14,
    args: { awayFrom: { x: 3, y: 64, z: 0 }, distance: 8, route: 'safe' },
  });
  assert.deepEqual(resampled.args.awayFrom, { x: 5, y: 64, z: 2 });
  assert.equal('from' in resampled.args, false);
});

test('_isHaltedEscapeAllowed rejects mc.move escape proposals with maxBreak > 0 or maxPlace > 0', async (t) => {
  const body = new FakeBodyAdapter();
  body.hasActiveHazard = (h) => h === 'lava';
  let executed = 0;
  body.execute = async () => {
    executed++;
    return { reached: true, effects: 'confirmed' };
  };
  const core = new DaemonCore({ body });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });
  await core.call('stop');

  const baseIntent = {
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    hazard: 'lava',
    safeOnlyRaw: true,
    isTyped: true,
    args: { to: { x: 4, y: 64, z: 0 }, route: 'safe', maxBreak: 0, maxPlace: 0 },
  };
  assert.equal(core._isHaltedEscapeAllowed(baseIntent), true);
  assert.equal(core._isHaltedEscapeAllowed({ ...baseIntent, args: { ...baseIntent.args, maxBreak: 1 } }), false);
  assert.equal(core._isHaltedEscapeAllowed({ ...baseIntent, args: { ...baseIntent.args, maxPlace: 1 } }), false);

  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now() + 10,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    hazard: 'lava',
    safeOnly: true,
    args: { to: { x: 4, y: 64, z: 0 }, route: 'safe', maxBreak: 1, maxPlace: 0 },
  });
  assert.equal(executed, 0);
});

test('DaemonCore profile switching via _bindBody preserves bindFallWaterArbiter and unbinds prior body', async (t) => {
  const bindings = [];
  const makeTrackedBody = (label) => {
    const b = new FakeBodyAdapter();
    const origBind = b.bindFallWaterArbiter.bind(b);
    b.bindFallWaterArbiter = (arbiter, stopLatch) => {
      bindings.push({ label, arbiter, stopLatch });
      return origBind(arbiter, stopLatch);
    };
    return b;
  };
  const bodyAlpha = makeTrackedBody('alpha');
  const bodyBeta = makeTrackedBody('beta');
  const core = new DaemonCore({
    body: bodyAlpha,
    profiles: ['alpha', 'beta'],
    resolveProfileServices: (p) => (p === 'beta' ? { body: bodyBeta } : { body: bodyAlpha }),
  });
  t.after(() => core.close());

  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].label, 'alpha');
  await core.call('connect', { profile: 'alpha' });
  await core.call('disconnect');

  await core.call('connect', { profile: 'beta' });
  assert.equal(bindings.length, 2);
  assert.equal(bindings[1].label, 'beta');
  assert.equal(bindings[1].arbiter, core.arbiter);
  assert.equal(bindings[1].stopLatch, core.stopLatch);
  assert.equal(core.arbiter.body, bodyBeta);
  assert.equal(bodyAlpha.listenerCount('reflex'), 0);
  assert.equal(bodyBeta.listenerCount('reflex'), 1);
});

test('clean job completion invokes body.releaseControlKeys()', async (t) => {
  const body = new FakeBodyAdapter();
  let released = 0;
  body.releaseControlKeys = () => {
    released++;
  };
  const core = new DaemonCore({ body });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const res = await core.call('run_script', {
    request_id: 'clean-release-keys',
    code: 'await mc.observe({ what: "state" }); return true;',
  });
  assert.equal(res.state, 'ok');
  assert.equal(released, 1);
});

test('clean job completion revokes lease instead of releasing when body.releaseControlKeys() returns false or rejects', async (t) => {
  for (const outcome of ['false', 'async_false', 'sync_throw', 'reject']) {
    const body = new FakeBodyAdapter();
    body.stopControls = () => true;
    body.releaseControlKeys = () => {
      if (outcome === 'false') return false;
      if (outcome === 'async_false') return Promise.resolve(false);
      if (outcome === 'sync_throw') throw new Error('sync_key_release_failed');
      return Promise.reject(new Error('key_release_failed'));
    };
    const core = new DaemonCore({ body });
    t.after(() => core.close());
    await core.call('connect', { profile: 'local' });

    const releaseSpy = t.mock.method(core.arbiter, 'release');
    const revokeSpy = t.mock.method(core.arbiter, 'revoke');

    const res = await core.call('run_script', {
      request_id: `revoke-on-dirty-keys-${outcome}`,
      code: 'await mc.observe({ what: "state" }); return true;',
    });
    assert.equal(res.state, 'ok', outcome);
    assert.equal(revokeSpy.mock.callCount(), 1, outcome);
    assert.equal(releaseSpy.mock.callCount(), 0, outcome);
    assert.ok(revokeSpy.mock.calls[0].arguments[0]?.jobId, outcome);
    assert.equal(core.active, null, outcome);
    assert.equal(core.arbiter.lease, null, outcome);
    assert.equal(core.arbiter.dirty, false, outcome);
  }
});

test('P1-1: disconnect()+connect(), fromReconnect, death, dimension, and repeated global stop() preserve unacknowledged owner halt until post-halt run_script ack', async (t) => {
  const body = new FakeBodyAdapter();
  const owners = new OwnerRegistry({ owners: ['Alex'] });
  const core = new DaemonCore({ body, owners, ownerAck: false });
  t.after(() => core.close());

  await core.call('connect', { profile: 'local' });
  body.playerChat('Alex', '先停一下');
  assert.equal(core.stopLatch.halted, true);
  assert.equal(core.stopLatch.haltOrigin, 'owner_chat');
  const haltSeq = core.stopLatch.haltQuerySeq;
  assert.ok(Number.isSafeInteger(haltSeq) && haltSeq > 0);

  body.emit('lifecycle', { epoch: core.epoch, type: 'dimension', dimension: 'the_nether' });
  await new Promise((r) => setImmediate(r));
  assert.equal(core.stopLatch.halted, true);
  assert.equal(core.stopLatch.haltOrigin, 'owner_chat');
  assert.equal(core.stopLatch.haltQuerySeq, haltSeq);

  body.emit('lifecycle', { epoch: core.epoch, type: 'death' });
  await new Promise((r) => setImmediate(r));
  assert.equal(core.stopLatch.halted, true);
  assert.equal(core.stopLatch.haltOrigin, 'owner_chat');
  assert.equal(core.stopLatch.haltQuerySeq, haltSeq);

  await core.disconnect({ preserveReconnect: true });
  await core.connect('local', { fromReconnect: true });
  assert.equal(core.stopLatch.halted, true);
  assert.equal(core.stopLatch.haltOrigin, 'owner_chat');
  assert.equal(core.stopLatch.haltQuerySeq, haltSeq);

  // Ordinary disconnect() + connect() MUST NOT clear a halted latch or owner fence.
  await core.call('disconnect');
  assert.equal(core.stopLatch.halted, true);
  await core.call('connect', { profile: 'local' });
  assert.equal(core.stopLatch.halted, true);
  assert.equal(core.stopLatch.haltOrigin, 'owner_chat');
  assert.equal(core.stopLatch.haltQuerySeq, haltSeq);

  // Repeated global stop() MUST preserve haltOrigin='owner_chat' + haltQuerySeq while bumping stopGeneration.
  const genBeforeStop = core.stopLatch.stopGeneration;
  await core.call('stop');
  assert.equal(core.stopLatch.stopGeneration, genBeforeStop + 1);
  assert.equal(core.stopLatch.halted, true);
  assert.equal(core.stopLatch.haltOrigin, 'owner_chat');
  assert.equal(core.stopLatch.haltQuerySeq, haltSeq);

  // Unacknowledged run_script is still fenced after reconnect + repeated global stop().
  await assert.rejects(
    core.call('run_script', { code: 'return 1;', request_id: 'p1-1-unacked-after-reconnect' }),
    (err) => err?.code === E.INTERRUPTED && err?.details?.reason === 'owner_halt_unacknowledged' && err?.details?.halt_query_seq === haltSeq,
  );
  assert.equal(core.stopLatch.halted, true);

  // Only explicit post-halt run_script acknowledging haltQuerySeq clears the fence and resumes autonomy.
  const resumed = await core.call('run_script', {
    code: 'return "ok";',
    request_id: 'p1-1-acked-after-reconnect',
    processed_after: haltSeq,
  });
  assert.equal(resumed.state, 'ok');
  assert.equal(core.stopLatch.halted, false);
  assert.equal(core.stopLatch.haltOrigin, 'none');
  assert.equal(core.stopLatch.haltQuerySeq, null);

  // Ordinary tool_stop also persists across disconnect() + connect() until resumed by run_script.
  await core.call('stop');
  assert.equal(core.stopLatch.halted, true);
  assert.equal(core.stopLatch.haltOrigin, 'tool_stop');
  await core.call('disconnect');
  await core.call('connect', { profile: 'local' });
  assert.equal(core.stopLatch.halted, true);
  assert.equal(core.stopLatch.haltOrigin, 'tool_stop');
  const postToolStop = await core.call('run_script', { code: 'return 2;', request_id: 'p1-1-post-tool-stop' });
  assert.equal(postToolStop.state, 'ok');
  assert.equal(core.stopLatch.halted, false);
});

test('get_events wakeFilter skips low-priority noise during wait while keeping queued events on wait_s=0', async (t) => {
  const body = new FakeBodyAdapter();
  const owners = new OwnerRegistry({ owners: ['Alex'] });
  let task = Promise.withResolvers();
  const core = new DaemonCore({
    body,
    owners,
    ownerAck: false,
    syncWaitMs: 50,
    runner: { start: () => ({ done: task.promise, stop: () => task.resolve({ state: 'stopped' }) }) },
  });
  t.after(async () => {
    task.resolve({ state: 'ok', effects: 'confirmed' });
    await core.close();
  });
  await core.call('connect', { profile: 'local' });

  const after = core.events.seq;
  let wokeEarly = false;
  const waiting = core.call('get_events', { after, wait_s: 5 }).then((res) => {
    wokeEarly = true;
    return res;
  });

  await new Promise((r) => setImmediate(r));
  // Low-priority events: non-owner chat, environment noise, tier > 10 reflex, and auto-acked job_finished.
  body.playerChat('Guest', 'hi there');
  body.emit('environment', { epoch: core.epoch, type: 'low_food', text: 'hungry' });
  core.events.append('reflex', { action: 'mc.use', tier: AUTONOMY_TIERS.BODY_MAINTENANCE, outcome: 'ok' });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(wokeEarly, false);

  // Owner <query> wakes waiter immediately and includes prior low-priority events since cursor.
  body.playerChat('Alex', '汇报一下');
  const page1 = await waiting;
  assert.ok(page1.events.some((e) => e.type === 'chat' && e.name === 'Guest'));
  assert.ok(page1.events.some((e) => e.type === 'reflex' && e.tier === AUTONOMY_TIERS.BODY_MAINTENANCE));
  assert.ok(page1.events.some((e) => e.type === 'query' && e.text === '汇报一下'));

  // Already-acked job_finished must also not wake get_events until a real wakeup arrives.
  const preJobCall = core.call('run_script', { code: 'return 1;', request_id: 'pre-ack', processed_after: page1.next_cursor });
  await Promise.resolve();
  task.resolve({ state: 'ok', effects: 'confirmed', returned: 1 });
  const doneReceipt = await preJobCall;
  const waitAfterJob = core.call('get_events', {
    after: doneReceipt.final_event_seq - 1,
    wait_s: 5,
    ack_job_id: doneReceipt.job_id,
    ack_final_seq: doneReceipt.final_event_seq,
  });
  let ackedWoke = false;
  waitAfterJob.then(() => { ackedWoke = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ackedWoke, false);
  body.playerChat('Alex', '确认了');
  const page2 = await waitAfterJob;
  assert.equal(page2.events[0].acked, true);
  assert.equal(page2.events[1].text, '确认了');

  // VITAL_ESCAPE reflex wakes immediately too.
  const afterVital = core.events.seq;
  const vitalWait = core.call('get_events', { after: afterVital, wait_s: 5 });
  setTimeout(() => {
    core.events.append('reflex', { action: 'mc.move', tier: AUTONOMY_TIERS.VITAL_ESCAPE, hazard: 'lava', outcome: 'ok' });
  }, 10);
  const vitalPage = await vitalWait;
  assert.equal(vitalPage.events[0].type, 'reflex');
  assert.equal(vitalPage.events[0].tier, AUTONOMY_TIERS.VITAL_ESCAPE);

  // wait_s: 0 still reads low-priority events immediately without blocking.
  body.playerChat('Guest', 'ping');
  const zeroPage = await core.call('get_events', { after: vitalPage.next_cursor, wait_s: 0 });
  assert.equal(zeroPage.events[0].type, 'chat');
});

test('hybrid fast owner-ack replies locally in <1s with live state, respects cooldown/stop-phrases/opt-out, and wires mc.say', async (t) => {
  const body = new FakeBodyAdapter({ position: { x: 12, y: 64, z: -8 } });
  const owners = new OwnerRegistry({ owners: ['Alex'] });
  const core = new DaemonCore({ body, owners, ownerAckCooldownMs: 500 });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // 1. Fast owner-ack replies to owner query with live pos & marks local_acked: true.
  const after1 = core.events.seq;
  body.playerChat('Alex', '你在哪？');
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(body.chatLines.length, 1);
  assert.match(body.chatLines[0], /\(12, 64, -8\)/);
  const qPage = await core.call('get_events', { after: after1, wait_s: 0 });
  assert.equal(qPage.events[0].type, 'query');
  assert.equal(qPage.events[0].local_acked, true);

  // 2. Cooldown suppresses back-to-back owner-ack within 500ms; stop phrase & non-owner never trigger owner-ack.
  body.playerChat('Alex', '还要多久？');
  body.playerChat('Guest', '你在哪？');
  body.playerChat('Alex', '停下');
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(body.chatLines.length, 1);

  // 3. In-script mc.say sends plain chat without acquiring write lease, enforces SCRIPT_MAX_SAY_CALLS & 600ms rate limit without crashing.
  let now = 10_000;
  const budgetCore = new DaemonCore({
    body: new FakeBodyAdapter(),
    commandPolicy: new CommandPolicy({ clock: () => (now += 1000) }),
    ownerAck: false,
  });
  t.after(() => budgetCore.close());
  await budgetCore.call('connect', { profile: 'local' });
  const sayBudgetRes = await budgetCore.call('run_script', {
    request_id: 'mc-say-budget',
    code: `
      const out = [];
      for (let i = 0; i < 7; i++) out.push(await mc.say({ text: 'step ' + i }));
      return out;
    `,
  });
  assert.equal(sayBudgetRes.state, 'ok');
  assert.equal(sayBudgetRes.returned.slice(0, 5).every((r) => r.sent === true && r.status === 'ok'), true);
  assert.equal(sayBudgetRes.returned[5].sent, false);
  assert.equal(sayBudgetRes.returned[5].status, 'blocked');
  assert.equal(sayBudgetRes.returned[5].reason, 'say_limit');
  assert.equal(sayBudgetRes.returned[6].reason, 'say_limit');

  // Verify rate_limited branch when calls happen < 600ms apart and ownerAck: false opt-out.
  const rateBody = new FakeBodyAdapter();
  const rateCore = new DaemonCore({ body: rateBody, owners: new OwnerRegistry({ owners: ['Alex'] }), ownerAck: false });
  t.after(() => rateCore.close());
  await rateCore.call('connect', { profile: 'local' });
  rateBody.playerChat('Alex', '你在吗？');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(rateBody.chatLines.length, 0);
  const afterOptOut = rateCore.events.seq;
  const rateRes = await rateCore.call('run_script', {
    request_id: 'mc-say-rate',
    processed_after: afterOptOut,
    code: `
      const a = await mc.say({ text: 'first line' });
      const b = await mc.say({ text: 'too fast' });
      return [a, b];
    `,
  });
  assert.equal(rateRes.state, 'ok');
  assert.equal(rateRes.returned[0].sent, true);
  assert.equal(rateRes.returned[1].sent, false);
  assert.equal(rateRes.returned[1].reason, 'rate_limited');
});

test('compact stderr strips mundane ok+confirmed rows while keeping diagnostics, and runtime() emits delta-compressed env', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { oak_planks: 4 } });
  const origExec = body.execute.bind(body);
  let calls = 0;
  body.execute = async (id, args, ctx) => {
    calls++;
    if (id === 'mc.use' && args.via === 'block' && calls === 2) {
      return { status: 'blocked', reason: 'no_path', effects: 'confirmed', dispatch: 'notSent' };
    }
    return origExec(id, args, ctx);
  };
  const core = new DaemonCore({ body, desktopCompact: true });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const mixed = await core.call('run_script', {
    request_id: 'strip-mundane-stderr',
    code: `
      await mc.equip({ item: 'oak_planks', destination: 'hand' });
      await mc.use({ via: 'block', aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'oak_planks' } });
      await mc.equip({ item: 'oak_planks', destination: 'hand' });
      return true;
    `,
  });
  assert.equal(mixed.state, 'ok');
  const lines = mixed.stderr.split('\n').map(JSON.parse);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].id, 'mc.use');
  assert.equal(lines[0].reason, 'no_path');
  assert.doesNotMatch(mixed.stderr, /mc\.equip/);

  // Verify env ([dayPhase, weather]) appears in initial runtime() and is omitted when unchanged in deltas.
  const origSnapshot = body.snapshot.bind(body);
  let liveEnv = { dayPhase: 'day', weather: 'clear', biome: null, light: 15 };
  body.snapshot = () => ({ ...origSnapshot(), env: liveEnv });
  const r1 = core.runtime('env-client', { desktopCompact: true, baseRev: undefined });
  assert.match(r1, /"w":\["day","clear"\]/);
  const rev1 = core.trackers.get('env-client').rev;
  body.pos = { x: 4, y: 64, z: 0 };
  const r2 = core.runtime('env-client', { desktopCompact: true, baseRev: rev1 });
  assert.doesNotMatch(r2, /"w":/);
  liveEnv = { dayPhase: 'night', weather: 'rain', biome: null, light: 4 };
  const r3 = core.runtime('env-client', { desktopCompact: true, baseRev: core.trackers.get('env-client').rev });
  assert.match(r3, /"w":\["night","rain"\]/);
});

test('non-killing COMBAT_DEFENSE pause blocks concurrent write RPCs until resume, enriches reflex events, and ignores preempted silent gazes', async (t) => {
  const body = new FakeBodyAdapter();
  let releasedKeys = 0;
  body.releaseControlKeys = () => { releasedKeys++; return true; };
  let task = Promise.withResolvers();
  let dispatch;
  const runner = {
    start(_code, rpc) {
      dispatch = rpc;
      return { done: task.promise, stop: () => task.resolve({ state: 'stopped' }) };
    },
  };
  const core = new DaemonCore({ body, runner, syncWaitMs: 5000 });
  t.after(async () => {
    task.resolve({ state: 'ok', effects: 'confirmed' });
    await core.close();
  });
  await core.call('connect', { profile: 'local' });

  const jobPromise = core.call('run_script', { code: 'hold', request_id: 'pause-wait-write' });
  await Promise.resolve();
  const reflexGate = Promise.withResolvers();
  const order = [];
  body.execute = async (id, args) => {
    order.push(`${id}:${args?.target ?? args?.to?.x ?? ''}`);
    if (id === 'mc.attack') {
      await reflexGate.promise;
      return { status: 'ok', hits: 2, target: 'zombie', effects: 'confirmed' };
    }
    return { status: 'ok', reached: true, effects: 'confirmed' };
  };

  const reflexPromise = core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    id: 'mc.attack',
    args: { target: 'zombie' },
    targetId: 7,
  });
  await Promise.resolve();
  assert.equal(releasedKeys >= 1, true);
  assert.ok(core.arbiter.pausedLease);

  // Foreground write issued during pause waits for reflex completion before executing.
  let moveResolved = false;
  const blockedMove = dispatch('mc.move', { to: { x: 5, y: 64, z: 0 } }).then((res) => {
    moveResolved = true;
    return res;
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(moveResolved, false);

  reflexGate.resolve();
  await reflexPromise;
  await blockedMove;
  assert.deepEqual(order, ['mc.attack:zombie', 'mc.move:5']);
  task.resolve({ state: 'ok', effects: 'confirmed', returned: 'done' });
  const jobDone = await jobPromise;
  assert.equal(jobDone.state, 'ok');

  const reflexEvents = core.events.read().events.filter((e) => e.type === 'reflex');
  assert.equal(reflexEvents.at(-1).action, 'mc.attack');
  assert.equal(reflexEvents.at(-1).tier, AUTONOMY_TIERS.COMBAT_DEFENSE);
  assert.equal(reflexEvents.at(-1).target, 'zombie');
  assert.equal(reflexEvents.at(-1).outcome, 'ok');

  // Preempted silent idle gaze does NOT count as failed/threw reflex.
  const silentGate = Promise.withResolvers();
  body.execute = async (id, _args, ctx) => {
    if (id === 'mc.look') {
      silentGate.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
    }
    return { status: 'ok', effects: 'confirmed' };
  };
  const silentRun = core.runReflex({
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now(),
    idle: { tier: AUTONOMY_TIERS.IDLE_AUTONOMY, id: 'mc.look', args: { yaw: 0.5, pitch: 0 }, silent: true },
  });
  await silentGate.promise;
  await core.call('run_script', { code: 'preempt-silent', request_id: 'preempt-silent-1' });
  task.resolve({ state: 'ok', effects: 'confirmed' });
  await silentRun;
  const reflexSnap = core.metricsSnapshot().smoothness.reflex;
  assert.equal(reflexSnap.failed, 0);
});

test('THREAT_RESPONSE (tier 20) preempting COMBAT_DEFENSE (tier 30) keeps paused foreground script alive and resumes cleanly', async (t) => {
  const body = new FakeBodyAdapter();
  body.releaseControlKeys = () => true;
  body.entities = [{ id: 10, name: 'creeper', type: 'hostile', category: 'hostile', pos: { x: 10, y: 64, z: 0 }, position: { x: 10, y: 64, z: 0 }, distance: 5 }];
  let task = Promise.withResolvers();
  let dispatch;
  const runner = {
    start(_code, rpc) {
      dispatch = rpc;
      return { done: task.promise, stop: () => task.resolve({ state: 'stopped' }) };
    },
  };
  const core = new DaemonCore({ body, runner, syncWaitMs: 5000 });
  t.after(async () => {
    task.resolve({ state: 'ok', effects: 'confirmed' });
    await core.close();
  });
  await core.call('connect', { profile: 'local' });

  const jobPromise = core.call('run_script', { code: 'hold', request_id: 'tier20-over-tier30' });
  await Promise.resolve();

  const combatGate = Promise.withResolvers();
  const threatStarted = Promise.withResolvers();
  const threatGate = Promise.withResolvers();
  const order = [];
  body.execute = async (id, args, ctx) => {
    order.push(`${id}:${args?.target ?? args?.awayFrom?.x ?? args?.to?.x ?? ''}`);
    if (id === 'mc.attack') {
      combatGate.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
    }
    if (id === 'mc.move' && args?.awayFrom) {
      threatStarted.resolve();
      await threatGate.promise;
      return { status: 'ok', reached: true, effects: 'confirmed' };
    }
    return { status: 'ok', reached: true, effects: 'confirmed' };
  };

  const combatRun = core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    id: 'mc.attack',
    args: { target: 'spider' },
    targetId: 9,
  }).catch(() => {});
  await combatGate.promise;
  assert.ok(core.arbiter.pausedLease);

  const threatRun = core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now() + 1,
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    id: 'mc.move',
    args: { awayFrom: { x: 10, y: 64, z: 0 }, distance: 8, route: 'safe' },
    targetId: 10,
    safeOnly: true,
  });
  await threatStarted.promise;
  assert.equal(core.active.stopping, false, 'paused foreground script must NOT be canceled by tier 20 preempting tier 30');
  assert.ok(core.arbiter.pausedLease, 'foreground script lease must stay paused until tier 20 finishes');

  threatGate.resolve();
  await Promise.all([combatRun, threatRun]);
  assert.equal(core.arbiter.pausedLease, null, 'paused foreground script must resume once tier 20 settles');

  const fgMove = await dispatch('mc.move', { to: { x: 5, y: 64, z: 0 } });
  assert.equal(fgMove.status, 'ok');
  task.resolve({ state: 'ok', effects: 'confirmed', returned: 'resumed' });
  const jobDone = await jobPromise;
  assert.equal(jobDone.state, 'ok');
  assert.equal(jobDone.returned, 'resumed');
  assert.deepEqual(order, ['mc.attack:spider', 'mc.move:10', 'mc.move:5']);
});

test('MF1: run_script aborts with INTERRUPTED when stop() or epoch change occurs while waiting on reflex transition', async (t) => {
  const body = new FakeBodyAdapter();
  let runnerStarts = 0;
  const runner = {
    start: () => {
      runnerStarts++;
      return { done: Promise.resolve({ state: 'ok', effects: 'confirmed', returned: 'started' }), stop() {} };
    },
  };
  const core = new DaemonCore({ body, runner });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // 1. stop() called while run_script is awaiting _reflexTransition must abort before startJob().
  let transitionGate = Promise.withResolvers();
  core._reflexTransition = { tier: AUTONOMY_TIERS.BODY_MAINTENANCE, promise: transitionGate.promise, source: 'reflex' };
  const stopRace = core.call('run_script', { code: 'return 1', request_id: 'mf1-stop-race' });
  await new Promise((r) => setImmediate(r));
  await core.call('stop');
  core._reflexTransition = null;
  transitionGate.resolve();
  await assert.rejects(stopRace, { code: 'INTERRUPTED' });
  assert.equal(runnerStarts, 0);
  assert.equal(core.active ?? null, null);

  // 2. Epoch change (e.g. death) while awaiting _reflexTransition must also abort before startJob().
  transitionGate = Promise.withResolvers();
  core._reflexTransition = { tier: AUTONOMY_TIERS.VITAL_ESCAPE, promise: transitionGate.promise, source: 'reflex' };
  const epochRace = core.call('run_script', { code: 'return 2', request_id: 'mf1-epoch-race' });
  await new Promise((r) => setImmediate(r));
  body.emit('lifecycle', { epoch: core.epoch, type: 'death' });
  core._reflexTransition = null;
  transitionGate.resolve();
  await assert.rejects(epochRace, { code: 'INTERRUPTED' });
  assert.equal(runnerStarts, 0);

  // 3. After an earlier stop() (halted=true) and respawn to READY, a new run_script waiting on a transition WITHOUT another stop() still succeeds.
  body.emit('lifecycle', { epoch: core.epoch, type: 'respawn' });
  await new Promise((r) => setImmediate(r));
  assert.equal(core.state, 'ready');
  assert.equal(core.stopLatch.halted, true);
  transitionGate = Promise.withResolvers();
  core._reflexTransition = { tier: AUTONOMY_TIERS.VITAL_ESCAPE, promise: transitionGate.promise, source: 'reflex' };
  const postStopCall = core.call('run_script', { code: 'return 3', request_id: 'mf1-post-stop-ok' });
  await new Promise((r) => setImmediate(r));
  core._reflexTransition = null;
  transitionGate.resolve();
  const res = await postStopCall;
  assert.equal(res.state, 'ok');
  assert.equal(runnerStarts, 1);
});

test('MF2: tier 30/40 reflex keeps real ScriptRunner JS script alive, preserves sent/unknown safety, and throws if revoked while paused', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { oak_planks: 2 } });
  const core = new DaemonCore({ body, syncWaitMs: 5000 });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // Part 1: Real ScriptRunner script survives tier 30 COMBAT_DEFENSE mid-write pause (notSent -> confirmed) and completes.
  let moveStarted = Promise.withResolvers();
  let moveExecs = 0;
  let attackExecs = 0;
  body.execute = (id, _args, ctx) => {
    if (id === 'mc.move') {
      moveExecs++;
      moveStarted.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => {
        reject(new ContractError(E.INTERRUPTED, 'paused before send', { details: { dispatch: 'notSent' } }));
      }, { once: true }));
    }
    if (id === 'mc.attack') {
      attackExecs++;
      return { status: 'ok', hits: 1, target: 'zombie', effects: 'confirmed' };
    }
    return { status: 'ok', equipped: true, effects: 'confirmed' };
  };

  const job1Call = core.call('run_script', {
    request_id: 'mf2-real-script-notsent',
    code: `
      const first = await mc.move({ to: { x: 3, y: 64, z: 0 } });
      const second = await mc.equip({ item: 'oak_planks', destination: 'hand' });
      return { first, second };
    `,
  });
  await moveStarted.promise;
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    id: 'mc.attack',
    args: { target: 'zombie' },
    targetId: 11,
  });
  const job1 = await job1Call;
  assert.equal(job1.state, 'ok');
  assert.equal(moveExecs, 1);
  assert.equal(attackExecs, 1);
  assert.deepEqual(job1.returned.first, {
    status: 'blocked',
    reason: 'paused_by_reflex',
    dispatch: 'notSent',
    effects: 'confirmed',
  });
  assert.equal(job1.returned.second.effects, 'confirmed');
  const snap1 = core.metricsSnapshot();
  assert.equal(snap1.error_codes.INTERNAL_ERROR ?? 0, 0);
  assert.equal(snap1.error_codes.INTERRUPTED ?? 0, 0);

  // Part 2: Mid-write pause with dispatch='sent' & effects='unknown' NEVER re-executes and preserves effects='unknown'.
  moveStarted = Promise.withResolvers();
  let sentMoveExecs = 0;
  body.execute = (id, _args, ctx) => {
    if (id === 'mc.move') {
      sentMoveExecs++;
      moveStarted.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => {
        reject(new ContractError('INTERRUPTED', 'aborted after packet dispatch', {
          details: { dispatch: 'sent', effects: 'unknown' },
        }));
      }, { once: true }));
    }
    return { status: 'ok', effects: 'confirmed' };
  };
  const job2Call = core.call('run_script', {
    request_id: 'mf2-real-script-sent-unknown',
    code: `return await mc.move({ to: { x: 4, y: 64, z: 0 } });`,
  });
  await moveStarted.promise;
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now() + 1,
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    id: 'mc.use',
    args: { via: 'held' },
    urgent: true,
  });
  const job2 = await job2Call;
  assert.equal(job2.state, 'ok');
  assert.equal(sentMoveExecs, 1);
  assert.deepEqual(job2.returned, {
    status: 'blocked',
    reason: 'paused_by_reflex',
    dispatch: 'sent',
    effects: 'unknown',
  });
  assert.equal(job2.effects, 'unknown');

  // Part 3: If paused lease is revoked (e.g. VITAL_ESCAPE or stop) while waiting in pausePromise, ActionArbiter.execute still throws.
  const lease3 = core.arbiter.acquire('paused-then-revoked', core.epoch, AUTONOMY_TIERS.COGNITIVE_TASK);
  const write3Started = Promise.withResolvers();
  const exec3 = core.arbiter.execute(lease3, true, (ctx) => {
    write3Started.resolve();
    return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => {
      reject(new ContractError('INTERRUPTED', 'paused then revoked'));
    }, { once: true }));
  });
  await write3Started.promise;
  await core.arbiter.suspend(lease3);
  await core.arbiter.revoke(lease3);
  await assert.rejects(exec3, { code: 'INTERRUPTED' });

  // Part 4: A dry untagged pause is confirmed; a legacy sent tag alone cannot prove settlement.
  const leaseUntagged = core.arbiter.acquire('r2-mf1-untagged', core.epoch, AUTONOMY_TIERS.COGNITIVE_TASK);
  const untaggedStarted = Promise.withResolvers();
  const execUntagged = core.arbiter.execute(leaseUntagged, true, (ctx) => {
    untaggedStarted.resolve();
    return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('untagged abort')), { once: true }));
  });
  await untaggedStarted.promise;
  await core.arbiter.suspend(leaseUntagged);
  assert.equal(core.arbiter.resume(leaseUntagged), true);
  assert.deepEqual(await execUntagged, {
    status: 'blocked',
    reason: 'paused_by_reflex',
    dispatch: 'notSent',
    effects: 'confirmed',
  });
  core.arbiter.release(leaseUntagged);

  const leaseWholeNotSent = core.arbiter.acquire('r2-mf1-whole-notsent', core.epoch, AUTONOMY_TIERS.COGNITIVE_TASK);
  const wholeStarted = Promise.withResolvers();
  const execWholeNotSent = core.arbiter.execute(leaseWholeNotSent, true, (ctx) => {
    wholeStarted.resolve();
    return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => {
      reject(new ContractError(E.INTERRUPTED, 'pre-send guard', { details: { wholeCallNotSent: true } }));
    }, { once: true }));
  });
  await wholeStarted.promise;
  await core.arbiter.suspend(leaseWholeNotSent);
  assert.equal(core.arbiter.resume(leaseWholeNotSent), true);
  assert.deepEqual(await execWholeNotSent, {
    status: 'blocked',
    reason: 'paused_by_reflex',
    dispatch: 'notSent',
    wholeCallNotSent: true,
    effects: 'confirmed',
  });
  core.arbiter.release(leaseWholeNotSent);

  const leaseSentOnly = core.arbiter.acquire('r2-mf1-sent-only', core.epoch, AUTONOMY_TIERS.COGNITIVE_TASK);
  const sentStarted = Promise.withResolvers();
  const execSentOnly = core.arbiter.execute(leaseSentOnly, true, (ctx) => {
    sentStarted.resolve();
    return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => {
      reject(new ContractError(E.INTERRUPTED, 'packet already sent', { details: { dispatch: 'sent' } }));
    }, { once: true }));
  });
  await sentStarted.promise;
  await core.arbiter.suspend(leaseSentOnly);
  assert.equal(core.arbiter.resume(leaseSentOnly), true);
  assert.deepEqual(await execSentOnly, {
    status: 'blocked',
    reason: 'paused_by_reflex',
    dispatch: 'sent',
    effects: 'unknown',
  });
  core.arbiter.release(leaseSentOnly);
});

test('SF2: get_events wakeFilter wakes on respawn and connection ready while ignoring connecting/spawning', async (t) => {
  const body = new FakeBodyAdapter();
  const core = new DaemonCore({ body });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const after1 = core.events.seq;
  let woke1 = false;
  const waitRespawn = core.call('get_events', { after: after1, wait_s: 5 }).then((res) => {
    woke1 = true;
    return res;
  });
  await new Promise((r) => setImmediate(r));
  core.events.append('connection', { state: 'connecting', connectionEpoch: core.epoch });
  core.events.append('connection', { state: 'spawning', connectionEpoch: core.epoch });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(woke1, false);

  core.events.append('respawn', { connectionEpoch: core.epoch });
  const page1 = await waitRespawn;
  assert.ok(page1.events.some((e) => e.type === 'respawn'));

  const after2 = page1.next_cursor;
  let woke2 = false;
  const waitReady = core.call('get_events', { after: after2, wait_s: 5 }).then((res) => {
    woke2 = true;
    return res;
  });
  await new Promise((r) => setImmediate(r));
  core.events.append('connection', { state: 'spawning', connectionEpoch: core.epoch });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(woke2, false);

  core.events.append('connection', { state: 'ready', connectionEpoch: core.epoch });
  const page2 = await waitReady;
  assert.ok(page2.events.some((e) => e.type === 'connection' && e.state === 'ready'));
});

test('M1-C: ActionArbiter normalizes non-throwing interrupted return only on reflex pause and never on stop', async (t) => {
  const body = new FakeBodyAdapter();
  const core = new DaemonCore({ body });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // 1. Adapter catches abort during reflex suspend() and returns { status:'blocked', reason:'interrupted' }.
  const lease1 = core.arbiter.acquire('nav-pause', core.epoch, AUTONOMY_TIERS.COGNITIVE_TASK);
  const started1 = Promise.withResolvers();
  const exec1 = core.arbiter.execute(lease1, true, (ctx) => {
    started1.resolve();
    return new Promise((resolve) => {
      ctx.signal.addEventListener('abort', () => {
        resolve({ status: 'blocked', reached: false, reason: 'interrupted', effects: 'confirmed' });
      }, { once: true });
    });
  });
  await started1.promise;
  await core.arbiter.suspend(lease1);
  assert.equal(core.arbiter.resume(lease1), true);
  const res1 = await exec1;
  assert.equal(res1.status, 'blocked');
  assert.equal(res1.reason, 'paused_by_reflex');
  assert.equal(res1.effects, 'confirmed');
  core.arbiter.release(lease1);

  // 2. Owner stop() / manual revoke NEVER gets turned into paused_by_reflex.
  const lease2 = core.arbiter.acquire('nav-stop', core.epoch, AUTONOMY_TIERS.COGNITIVE_TASK);
  const started2 = Promise.withResolvers();
  const exec2 = core.arbiter.execute(lease2, true, (ctx) => {
    started2.resolve();
    return new Promise((resolve) => {
      ctx.signal.addEventListener('abort', () => {
        resolve({ status: 'blocked', reached: false, reason: 'interrupted', effects: 'confirmed' });
      }, { once: true });
    });
  });
  await started2.promise;
  await core.arbiter.revoke(lease2);
  const res2 = await exec2;
  assert.equal(res2.reason, 'interrupted');
});

test('M1-C: DaemonCore unifies AutonomyStack on body, records outcomes once, and blocks tier-60/non-urgent eat during run_script RPC gaps', async (t) => {
  const body = new FakeBodyAdapter();
  let boundArgs = null;
  const fakeAutonomy = {
    epoch: 0,
    setEpoch(e) { this.epoch = e; },
  };
  let driverOutcomeCalls = 0;
  body.autonomy = fakeAutonomy;
  body.bindAutonomyStack = (stack, stopLatch, extra) => {
    boundArgs = { stack, stopLatch, extra };
    body.autonomy = stack;
  };
  body.recordReflexOutcome = (entry) => {
    driverOutcomeCalls++;
    return boundArgs.stack.recordReflexOutcome(entry);
  };

  let runnerDispatch;
  let task = Promise.withResolvers();
  const runner = {
    start: (_code, dispatch) => {
      runnerDispatch = dispatch;
      return { done: task.promise, stop() { task.resolve({ state: 'stopped', effects: 'unknown' }); } };
    },
  };
  const core = new DaemonCore({ body, runner, syncWaitMs: 5000 });
  t.after(async () => {
    task.resolve({ state: 'ok', effects: 'confirmed', returned: 'done' });
    await core.close();
  });
  await core.call('connect', { profile: 'local' });

  assert.equal(body.autonomy, core.reflex.stack);
  assert.equal(boundArgs.stopLatch, core.stopLatch);
  assert.equal(boundArgs.extra.isForegroundActive(), false);

  // Start run_script and pause in an RPC gap (core.active !== null, lease.write === null).
  const executed = [];
  body.execute = (id) => { executed.push(id); return { status: 'ok', effects: 'confirmed' }; };
  const jobPromise = core.call('run_script', { code: 'gap', request_id: 'fg-gap-check' });
  await Promise.resolve();
  assert.equal(core.arbiter.lease?.tier, AUTONOMY_TIERS.COGNITIVE_TASK);
  assert.equal(core.arbiter.lease?.write ?? null, null);
  assert.equal(boundArgs.extra.isForegroundActive(), true);

  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    id: 'mc.move',
    ruleId: 'idle_pickup',
    args: { entityId: 99, route: 'safe' },
  });
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now() + 1,
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    id: 'mc.use',
    args: { via: 'held', held: 'bread' },
    urgent: false,
  });
  assert.deepEqual(executed, []);

  // Even if no arbiter lease is currently held while core.active is running, gap protection STILL blocks non-urgent eat & tier-60.
  const heldLease = core.arbiter.lease;
  core.arbiter.lease = null;
  assert.equal(boundArgs.extra.isForegroundActive(), true);
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now() + 2,
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    id: 'mc.use',
    args: { via: 'held', held: 'bread' },
    urgent: false,
  });
  assert.deepEqual(executed, []);
  core.arbiter.lease = heldLease;

  // Urgent eating CAN run during the gap, and outcome is recorded once.
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now() + 3,
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    id: 'mc.use',
    args: { via: 'held', held: 'bread' },
    urgent: true,
  });
  assert.deepEqual(executed, ['mc.use']);
  assert.equal(driverOutcomeCalls, 1);

  task.resolve({ state: 'ok', effects: 'confirmed', returned: 'ok' });
  await jobPromise;
  assert.equal(boundArgs.extra.isForegroundActive(), false);
  assert.ok(runnerDispatch);
});

test('M1-C: Option 2A owner chat gives crisp factual replies immediately and cancels delayed general ack when say arrives in grace window', async (t) => {
  let chatClock = 10_000;
  const body = new FakeBodyAdapter({ position: { x: 278, y: -52, z: 81 }, inventory: { raw_iron: 12, oak_log: 4 } });
  const owners = new OwnerRegistry({ owners: ['Alex'] });
  const core = new DaemonCore({
    body,
    owners,
    commandPolicy: new CommandPolicy({ clock: () => (chatClock += 1000) }),
    ownerAckCooldownMs: 0,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // 1. Pure factual queries answer immediately without "转告大脑" or double-word bugs.
  const seqBeforeFactual = core.events.seq;
  body.playerChat('Alex', '包里有多少铁矿');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(body.chatLines.length, 1);
  assert.match(body.chatLines[0], /12/);
  assert.doesNotMatch(body.chatLines[0], /转告大脑|还在正在|目前目前/);
  const factualPage = await core.call('get_events', { after: seqBeforeFactual, wait_s: 0 });
  assert.equal(factualPage.events[0].local_acked, true);

  // 2. General instruction defers cleanly without emitting delayed boilerplate even after grace window.
  const afterGeneral1 = core.events.seq;
  body.playerChat('Alex', '去帮我挖点铁矿');
  await new Promise((r) => setTimeout(r, 110));
  assert.equal(body.chatLines.length, 1);
  const earlyPage = await core.call('get_events', { after: afterGeneral1, wait_s: 0 });
  assert.equal(earlyPage.events[0].local_acked, false);
  assert.equal(earlyPage.events[0].local_answered, false);

  // 3. Explicit say({ reply_to }) replies once without interference from any grace timer.
  const afterReplyTo = core.events.seq;
  body.playerChat('Alex', '顺便烧一炉铁');
  const replyPage = await core.call('get_events', { after: afterReplyTo, wait_s: 0 });
  const qSeq = replyPage.events[0].seq;
  await core.call('say', { text: '好，这就去烧铁。', request_id: 'say-reply-to', reply_to: qSeq });
  await new Promise((r) => setTimeout(r, 110));
  assert.equal(body.chatLines.length, 2);
  assert.equal(body.chatLines[1], '好，这就去烧铁。');
  assert.equal(core.events.rows.find((r) => r.event.seq === qSeq)?.event.local_acked, false);

  // 4. Direct say() without reply_to also emits a single clean line.
  const afterFallback = core.events.seq;
  body.playerChat('Alex', '做把铁镐吧');
  const fallbackPage = await core.call('get_events', { after: afterFallback, wait_s: 0 });
  await core.call('say', { text: '马上做铁镐。', request_id: 'say-fallback' });
  await new Promise((r) => setTimeout(r, 110));
  assert.equal(body.chatLines.length, 3);
  assert.equal(body.chatLines[2], '马上做铁镐。');
  assert.equal(core.events.rows.find((r) => r.event.seq === fallbackPage.events[0].seq)?.event.local_acked, false);
});

async function createM3CTestCore(t, { runner, bodyOpts = {}, coreOpts = {}, autoConnect = true } = {}) {
  const { FakeBodyAdapter } = await import('../../dist/body/testing/fake-body-adapter.js');
  const { DaemonCore } = await import('../../dist/daemon/daemon-core.js');
  const body = new FakeBodyAdapter(bodyOpts);
  const core = new DaemonCore({
    body,
    runner,
    syncWaitMs: 5000,
    ...coreOpts,
  });
  t?.after?.(() => core.close());
  if (autoConnect) await core.call('connect', { profile: 'local' });
  return { body, core };
}

test('M3-C run_script playbook normalization, dedup, status summary, and capabilities catalog', async (t) => {
  const calls = [];
  const runner = {
    start(sourceOrOpts, dispatch, opts) {
      const done = this.run(sourceOrOpts, dispatch, opts);
      return { pid: 1, done, stop: () => done };
    },
    async run(sourceOrOpts, opts) {
      calls.push({ sourceOrOpts, opts });
      return {
        state: 'ok',
        elapsed_ms: 10,
        api_calls: 2,
        effects: 'confirmed',
        stdout: '',
        stderr: '',
        returned: { status: 'ok', seen: sourceOrOpts.params },
        truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
      };
    },
  };
  const { core } = await createM3CTestCore(t, { runner });

  // Conflicting code + playbook rejected cleanly.
  await assert.rejects(
    () => core.call('run_script', { code: 'return 1', playbook: 'survey', request_id: 'm3c-conflict-args' }),
    (err) => err?.code === 'BAD_ARGUMENT',
  );

  // status({ capabilities: true }) exposes playbooks summary list.
  const capStatus = await core.call('status', { capabilities: true });
  assert.ok(Array.isArray(capStatus.playbooks));
  assert.ok(capStatus.playbooks.some((p) => p && typeof p.id === 'string' && typeof p.summary === 'string'));

  // Playbook invocation deduplicates identically across parameter key ordering, and distinct params conflict.
  const r1 = await core.call('run_script', {
    playbook: 'survey',
    params: { radius: 16, targets: ['#ores', 'coal_ore'], cluster: true },
    request_id: 'm3c-dedup-1',
  });
  const r1Dup = await core.call('run_script', {
    playbook: 'survey',
    params: { cluster: true, targets: ['#ores', 'coal_ore'], radius: 16 },
    request_id: 'm3c-dedup-1',
  });
  assert.equal(r1Dup.job_id, r1.job_id);
  assert.equal(calls.length, 1);

  await assert.rejects(
    () => core.call('run_script', {
      playbook: 'survey',
      params: { targets: ['#logs'], radius: 16 },
      request_id: 'm3c-dedup-1',
    }),
    (err) => err?.code === 'REQUEST_CONFLICT',
  );
  assert.equal(core.metrics.snapshot().tokens_and_payload.script_source.playbook_jobs >= 1, true);
});

test('M3-C running status exposes inputSummary without corrupting physical input metrics', async (t) => {
  let releaseRun;
  const runner = {
    start(sourceOrOpts, dispatch, opts) {
      const done = this.run(sourceOrOpts, dispatch, opts);
      return { pid: 1, done, stop: () => { releaseRun?.(); return done; } };
    },
    async run() {
      await new Promise((resolve) => { releaseRun = resolve; });
      return {
        state: 'ok',
        elapsed_ms: 30,
        api_calls: 1,
        effects: 'none',
        stdout: '',
        stderr: '',
        returned: { status: 'ok' },
        truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
      };
    },
  };
  t.after(() => releaseRun?.());
  const { core } = await createM3CTestCore(t, { runner, coreOpts: { syncWaitMs: 30 } });

  const started = await core.call('run_script', {
    playbook: 'travel',
    params: { to: { x: 10, y: 64, z: -5 } },
    request_id: 'm3c-running-status',
  });
  assert.equal(started.state, 'running');
  const st = await core.call('status', { job_id: started.job_id });
  assert.equal(st.state, 'running');
  assert.equal(st.input?.mode, 'playbook');
  assert.equal(st.input?.playbook, 'travel');

  releaseRun();
  await core.call('get_events', { after: 0, wait_s: 1 });
  const snap = core.metrics.snapshot();
  assert.equal(snap.smoothness.body_timeline.jobs_with_input, 0);
  assert.equal(snap.smoothness.phases?.first_input_ms, undefined);
});

test('M3-C MissionSupervisor multi-segment recovery, unknown-effect escalation, 2-failure boundary, and hot-reload overrideDir', async (t) => {
  // 1. Gather hits inventory_full -> transfer(make_room) -> gather completes under ONE job_id & ONE job_finished + passes overrideDir.
  const segmentCalls = [];
  const runner = {
    async run(sourceOrOpts) {
      segmentCalls.push({
        playbook: sourceOrOpts.playbook,
        params: sourceOrOpts.params,
        overrideDir: sourceOrOpts.overrideDir,
      });
      if (sourceOrOpts.playbook === 'gather' && segmentCalls.filter((c) => c.playbook === 'gather').length === 1) {
        return {
          state: 'ok',
          elapsed_ms: 20,
          api_calls: 10,
          effects: 'confirmed',
          stdout: '',
          stderr: '',
          returned: {
            status: 'blocked',
            reason: 'inventory_full',
            confirmed: { raw_iron: 8 },
            remaining: { raw_iron: 8 },
            checkpoint: { step: 'mine_vein' },
          },
          truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
        };
      }
      if (sourceOrOpts.playbook === 'transfer') {
        return {
          state: 'ok',
          elapsed_ms: 15,
          api_calls: 6,
          effects: 'confirmed',
          stdout: '',
          stderr: '',
          returned: { status: 'ok', freedSlots: 4 },
          truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
        };
      }
      return {
        state: 'ok',
        elapsed_ms: 25,
        api_calls: 12,
        effects: 'confirmed',
        stdout: '',
        stderr: '',
        returned: { status: 'ok', confirmed: { raw_iron: 16 }, remaining: {} },
        truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
      };
    },
  };
  const { core } = await createM3CTestCore(t, {
    runner,
    coreOpts: { playbookOverrideDir: 'D:\\custom\\playbooks' },
  });

  const beforeSeq = core.events.seq;
  const gatherRes = await core.call('run_script', {
    playbook: 'gather',
    params: { item: 'raw_iron', net_gain: 16 },
    request_id: 'm3c-gather-bagfull',
  });
  assert.equal(gatherRes.state, 'ok');
  assert.equal(gatherRes.api_calls, 28);
  assert.deepEqual(segmentCalls.map((c) => c.playbook), ['gather', 'transfer', 'gather']);
  assert.equal(segmentCalls[1].params.mode, 'make_room');
  assert.ok(segmentCalls.every((c) => c.overrideDir === 'D:\\custom\\playbooks'));

  const evPage = await core.call('get_events', { after: beforeSeq, wait_s: 0 });
  const finished = evPage.events.filter((e) => e.type === 'job_finished');
  assert.equal(finished.length, 1);
  assert.equal(finished[0].job_id, gatherRes.job_id);

  // 2. effects === 'unknown' stops immediately and escalates without retrying uncertain write.
  let unknownCount = 0;
  const runnerUnknown = {
    async run() {
      unknownCount += 1;
      return {
        state: 'ok',
        elapsed_ms: 10,
        api_calls: 4,
        effects: 'unknown',
        stdout: '',
        stderr: '',
        returned: { status: 'ok' },
        truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
      };
    },
  };
  const { core: unknownCore } = await createM3CTestCore(t, { runner: runnerUnknown });
  const unkRes = await unknownCore.call('run_script', {
    playbook: 'gather',
    params: { item: 'iron_ore', net_gain: 4 },
    request_id: 'm3c-unknown-stop',
  });
  assert.equal(unknownCount, 1);
  assert.equal(unkRes.effects, 'unknown');
  assert.equal(unkRes.returned?.status, 'escalate');
  assert.ok(Buffer.byteLength(JSON.stringify(unkRes.returned), 'utf8') < 400);

  // 3. Unauthorized diamond tool spend tries non-diamond-craft sustain borrow once, then escalates instead of crafting diamond gear silently.
  const diamondRunnerCalls = [];
  const diamondRunnerParams = [];
  const diamondRunner = {
    async run(sourceOrOpts) {
      diamondRunnerCalls.push(sourceOrOpts.playbook);
      diamondRunnerParams.push(structuredClone(sourceOrOpts.params ?? {}));
      if (sourceOrOpts.playbook === 'sustain') {
        return {
          state: 'ok',
          elapsed_ms: 10,
          api_calls: 2,
          effects: 'none',
          stdout: '',
          stderr: '',
          returned: { status: 'escalate', reason: 'diamond_craft_requires_approval' },
          truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
        };
      }
      return {
        state: 'ok',
        elapsed_ms: 10,
        api_calls: 3,
        effects: 'none',
        stdout: '',
        stderr: '',
        returned: {
          status: 'blocked',
          reason: 'needs_tool',
          minToolTier: 4,
          tool: 'diamond_pickaxe',
          confirmed: {},
          remaining: { obsidian: 4 },
        },
        truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
      };
    },
  };
  const { core: diamondCore } = await createM3CTestCore(t, { runner: diamondRunner });
  const diamondRes = await diamondCore.call('run_script', {
    playbook: 'gather',
    params: { item: 'obsidian', net_gain: 4 },
    request_id: 'm3c-no-diamond-spend',
  });
  assert.deepEqual(diamondRunnerCalls, ['gather', 'sustain']);
  assert.equal(diamondRunnerParams[1].allowChestSearch, true);
  assert.equal(diamondRunnerParams[1].allowDiamondCraft, undefined);
  assert.equal(diamondRes.returned?.status, 'escalate');
  assert.equal(diamondRes.returned?.reason, 'diamond_craft_requires_approval');
  assert.ok(Buffer.byteLength(JSON.stringify(diamondRes.returned), 'utf8') < 400);

  // 4. Two failed attempts across distinct recovery strategies emit compact <400-byte escalation receipt.
  let twoFailCalls = 0;
  const twoFailRunner = {
    async run(sourceOrOpts) {
      twoFailCalls += 1;
      if (sourceOrOpts.playbook === 'sustain') {
        return {
          state: 'ok',
          elapsed_ms: 10,
          api_calls: 3,
          effects: 'confirmed',
          stdout: '',
          stderr: '',
          returned: { status: 'ok' },
          truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
        };
      }
      const attempt = twoFailCalls;
      return {
        state: 'ok',
        elapsed_ms: 10,
        api_calls: 5,
        effects: 'none',
        stdout: '',
        stderr: '',
        returned: {
          status: 'blocked',
          reason: attempt === 1 ? 'need_food' : 'inventory_full',
          confirmed: { coal: 2 },
          remaining: { coal: 10 },
          checkpoint: { node: 'shaft_2' },
        },
        truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
      };
    },
  };
  const { core: failCore } = await createM3CTestCore(t, {
    runner: twoFailRunner,
    bodyOpts: {
      self: { health: 10, food: 6 },
      inventory: [{ name: 'cooked_beef', count: 4, slot: 36 }],
    },
  });
  const failRes = await failCore.call('run_script', {
    playbook: 'gather',
    params: { item: 'coal', net_gain: 12 },
    request_id: 'm3c-two-failures',
  });
  assert.equal(failRes.returned?.status, 'escalate');
  assert.ok(Buffer.byteLength(JSON.stringify(failRes.returned), 'utf8') < 400);

  // 5. Unresolved partial effects on a non-recoverable blocker escalate immediately without blind retries.
  let partialCount = 0;
  const { core: partialCore } = await createM3CTestCore(t, {
    runner: {
      async run() {
        partialCount += 1;
        return {
          state: 'ok',
          elapsed_ms: 8,
          api_calls: 4,
          effects: 'partial',
          stdout: '',
          stderr: '',
          returned: { status: 'partial', reason: 'no_targets_found', confirmed: { coal: 3 }, remaining: { coal: 9 } },
          truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
        };
      },
    },
  });
  const partialRes = await partialCore.call('run_script', {
    playbook: 'gather',
    params: { item: 'coal', net_gain: 12 },
    request_id: 'm3c-partial-escalate',
  });
  assert.equal(partialCount, 1);
  assert.equal(partialRes.effects, 'partial');
  assert.equal(partialRes.returned?.status, 'escalate');

  // 6. Authorized stone/iron tool depletion inserts sustain({ needs: ['tool'] }) and completes gather.
  const toolSeq = [];
  const { core: toolCore } = await createM3CTestCore(t, {
    runner: {
      async run(sourceOrOpts) {
        toolSeq.push({ playbook: sourceOrOpts.playbook, params: sourceOrOpts.params });
        if (sourceOrOpts.playbook === 'gather' && toolSeq.length === 1) {
          return {
            state: 'ok',
            elapsed_ms: 10,
            api_calls: 2,
            effects: 'none',
            stdout: '',
            stderr: '',
            returned: { status: 'escalate', reason: 'needs_tool', needed_tool: 'stone_pickaxe', confirmed: {}, remaining: { iron_ore: 6 } },
            truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
          };
        }
        return {
          state: 'ok',
          elapsed_ms: 12,
          api_calls: 4,
          effects: 'confirmed',
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: { iron_ore: 6 }, remaining: 0 },
          truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
        };
      },
    },
  });
  const toolRes = await toolCore.call('run_script', {
    playbook: 'gather',
    params: { item: 'iron_ore', net_gain: 6 },
    request_id: 'm3c-tool-recovery',
  });
  assert.equal(toolRes.state, 'ok');
  assert.deepEqual(toolSeq.map((s) => s.playbook), ['gather', 'sustain', 'gather']);
  assert.deepEqual(toolSeq[1].params.needs, ['tool']);
  assert.equal(toolSeq[1].params.toolItem, 'stone_pickaxe');
});

test('M3-C get_events slim active-job keepalive avoids periodic_anchor spam while retaining idle anchor', async (t) => {
  let finishJob;
  const runner = {
    start(sourceOrOpts, dispatch, opts) {
      const done = this.run(sourceOrOpts, dispatch, opts);
      return { pid: 1, done, stop: () => { finishJob?.(); return done; } };
    },
    async run() {
      await new Promise((resolve) => { finishJob = resolve; });
      return {
        state: 'ok',
        elapsed_ms: 50,
        api_calls: 1,
        effects: 'none',
        stdout: '',
        stderr: '',
        returned: { status: 'ok' },
        truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
      };
    },
  };
  t.after(() => finishJob?.());
  const { core } = await createM3CTestCore(t, { runner, coreOpts: { syncWaitMs: 25, desktopCompact: true } });

  const startRes = await core.call('run_script', {
    code: 'return 1',
    request_id: 'm3c-keepalive-job',
  });
  assert.equal(startRes.state, 'running');

  // Establish initial full anchor via get_events.
  const initPage = await core.call('get_events', { after: core.events.seq, wait_s: 0 });
  assert.match(initPage.runtime_state, /<runtime_state\b/);
  const anchorRevMatch = initPage.runtime_state.match(/\brev="(\d+)"/);
  assert.ok(anchorRevMatch);
  const stableRev = Number(anchorRevMatch[1]);

  // 12 consecutive empty keepalives (both auto stateAck and explicit state_rev) while active job runs must NOT trigger periodic_anchor.
  for (let i = 0; i < 6; i += 1) {
    const autoKeepalive = await core.call('get_events', {
      after: core.events.seq,
      wait_s: 0,
    }, { stateAck: { epoch: core.epoch, rev: stableRev } });
    assert.equal(autoKeepalive.events.length, 0);
    assert.match(autoKeepalive.runtime_state, new RegExp(`base_rev="${stableRev}"`));
    assert.equal(/<inv\b|<nearby\b|<self\b/.test(autoKeepalive.runtime_state), false);
  }
  for (let i = 0; i < 6; i += 1) {
    const keepalivePage = await core.call('get_events', {
      after: core.events.seq,
      wait_s: 0,
      state_rev: stableRev,
    });
    assert.equal(keepalivePage.events.length, 0);
    assert.match(keepalivePage.runtime_state, new RegExp(`base_rev="${stableRev}"`));
    assert.equal(/<inv\b|<nearby\b|<self\b/.test(keepalivePage.runtime_state), false);
  }
  assert.equal(core.metrics.snapshot().tokens_and_payload.runtime_state.full_render_reasons.periodic_anchor ?? 0, 0);

  const seqBeforeFinish = core.events.seq;
  finishJob();
  const donePage = await core.call('get_events', { after: seqBeforeFinish, wait_s: 1 });
  assert.ok(donePage.events.some((e) => e.type === 'job_finished'));
  let curRev = Number(/\brev="(\d+)"/.exec(donePage.runtime_state)?.[1] ?? stableRev);

  // After job finishes (idle), normal stateAck delta polls trigger periodic_anchor at anchorInterval (8).
  for (let i = 0; i < 10; i += 1) {
    const idlePage = await core.call('get_events', { after: core.events.seq, wait_s: 0 }, {
      stateAck: { epoch: core.epoch, rev: curRev },
    });
    const nextRevMatch = /\brev="(\d+)"/.exec(idlePage.runtime_state);
    if (nextRevMatch) curRev = Number(nextRevMatch[1]);
    if ((core.metrics.snapshot().tokens_and_payload.runtime_state.full_render_reasons.periodic_anchor ?? 0) >= 1) {
      break;
    }
  }
  assert.equal(core.metrics.snapshot().tokens_and_payload.runtime_state.full_render_reasons.periodic_anchor >= 1, true);
});

test('R1-D regressions: MissionSupervisor primaryCheckpoint isolation, hard wallMs deadline, diagnostic stderr preservation, targeted stop(completedJob), vitals chat precedence, and keepalive rev consistency', async (t) => {
  // 1. P1-5: sustain recovery never overwrites primary remaining/confirmed, and failed/escalated recovery never resumes primary.
  const p15Calls = [];
  let p15Food = 20;
  let p15Health = 20;
  const p15Supervisor = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        p15Calls.push({ playbook: opts.playbook, params: opts.params, checkpoint: opts.runtimeCtx.checkpoint });
        if (opts.playbook === 'gather' && p15Calls.length === 1) {
          p15Food = 8;
          p15Health = 10;
          return {
            state: 'ok',
            elapsed_ms: 5,
            api_calls: 3,
            effects: 'confirmed',
            stdout: '',
            stderr: '',
            returned: { status: 'blocked', reason: 'low_food', confirmed: { raw_iron: 4 }, remaining: 6 },
            truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
          };
        }
        if (opts.playbook === 'sustain') {
          p15Food = 20;
          p15Health = 20;
          return {
            state: 'ok',
            elapsed_ms: 5,
            api_calls: 2,
            effects: 'confirmed',
            stdout: '',
            stderr: '',
            returned: { status: 'ok', confirmed: 1, remaining: 0 },
            truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
          };
        }
        return {
          state: 'ok',
          elapsed_ms: 5,
          api_calls: 4,
          effects: 'confirmed',
          stdout: '',
          stderr: '',
          returned: { status: 'ok', confirmed: { raw_iron: 6 }, remaining: 0 },
          truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
        };
      },
    }),
    getBody: () => ({
      snapshot: () => ({ health: p15Health, food: p15Food, emptySlots: 10, inventory: { cooked_beef: 3 }, pos: { x: 0, y: 64, z: 0 } }),
      toolSnapshot: () => ({ food: { safeCount: 3 } }),
    }),
    getPolicy: () => ({ allowAutoDrop: true, keepItems: [] }),
  });

  const p15Ok = await p15Supervisor.start({
    playbook: 'gather',
    params: { item: 'raw_iron', net_gain: 10 },
  }, { dispatch: async () => ({}) }).done;
  assert.equal(p15Ok.state, 'ok');
  assert.deepEqual(p15Calls.map((c) => c.playbook), ['gather', 'sustain', 'gather']);
  assert.equal(p15Calls[2].params.net_gain, 6);
  assert.equal(p15Calls[2].checkpoint.remaining, 6);
  assert.deepEqual(p15Ok.returned.confirmed, { raw_iron: 10 });

  // Failed/escalated sustain must NOT resume primary with bogus remaining (even when snapshot also has low food).
  const p15EscCalls = [];
  let escHealth = 20;
  let escFood = 20;
  const p15EscSupervisor = new MissionSupervisor({
    getRunner: () => ({
      async run(opts) {
        p15EscCalls.push({ playbook: opts.playbook, params: opts.params });
        if (opts.playbook === 'gather') {
          escHealth = 10;
          escFood = 6;
          return {
            state: 'ok',
            elapsed_ms: 4,
            api_calls: 2,
            effects: 'none',
            stdout: '',
            stderr: '',
            returned: { status: 'blocked', reason: 'needs_tool', needed_tool: 'stone_pickaxe', confirmed: { iron_ore: 1 }, remaining: 7 },
            truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
          };
        }
        return {
          state: 'ok',
          elapsed_ms: 4,
          api_calls: 2,
          effects: 'confirmed',
          stdout: '',
          stderr: '',
          returned: { status: 'escalate', reason: 'missing_cobblestone', confirmed: 0, remaining: 1 },
          truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
        };
      },
    }),
    getBody: () => ({
      snapshot: () => ({ health: escHealth, food: escFood, emptySlots: 10, inventory: { cooked_beef: 2 }, pos: { x: 0, y: 64, z: 0 } }),
      toolSnapshot: () => ({ food: { safeCount: 2 } }),
    }),
    getPolicy: () => ({ allowAutoDrop: true, keepItems: [] }),
  });

  const p15Esc = await p15EscSupervisor.start({
    playbook: 'gather',
    params: { item: 'iron_ore', net_gain: 8 },
  }, { dispatch: async () => ({}) }).done;
  assert.equal(p15Esc.state, 'error');
  assert.equal(p15Esc.error?.code, 'OBJECTIVE_BLOCKED');
  assert.deepEqual(p15EscCalls.map((c) => c.playbook), ['gather', 'sustain']);
  assert.equal(p15Esc.returned.status, 'escalate');
  assert.equal(p15Esc.returned.reason, 'missing_cobblestone');
  assert.equal(p15Esc.returned.remaining, 7);

  // 2. P1-6: Single hard wallMs deadline stops delayed segment with TIMEOUT and passes remaining wallMs / blocks late dispatch.
  let seg1Stopped = false;
  const seenWallMs = [];
  const timeoutSupervisor = new MissionSupervisor({
    wallMs: 60,
    getRunner: () => ({
      start(opts) {
        seenWallMs.push(opts.wallMs);
        const task = Promise.withResolvers();
        return {
          pid: 1,
          done: task.promise,
          stop() {
            seg1Stopped = true;
            task.resolve({ state: 'stopped', effects: 'confirmed', api_calls: 0, stdout: '', stderr: '', returned: null, truncated: {} });
            return task.promise;
          },
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10 }) }),
    getPolicy: () => ({}),
  });
  const timeoutRes = await timeoutSupervisor.start({ playbook: 'survey', params: {} }, { dispatch: async () => ({}) }).done;
  assert.equal(seg1Stopped, true);
  assert.equal(timeoutRes.state, 'error');
  assert.equal(timeoutRes.error.code, 'TIMEOUT');
  assert.ok(seenWallMs[0] > 0 && seenWallMs[0] <= 60);

  // Multi-segment budget exhaustion before second segment dispatch refuses dispatch with TIMEOUT.
  const seg2WallMs = [];
  let dispatchCount = 0;
  const multiSegTimeout = new MissionSupervisor({
    wallMs: 45,
    getRunner: () => ({
      start(opts) {
        dispatchCount += 1;
        seg2WallMs.push(opts.wallMs);
        return {
          pid: dispatchCount,
          done: new Promise((resolve) => setTimeout(() => resolve({
            state: 'ok',
            effects: 'confirmed',
            api_calls: 1,
            stdout: '',
            stderr: '',
            returned: { status: 'checkpoint', remaining: 4 },
            truncated: {},
          }), 55)),
          stop() {},
        };
      },
    }),
    getBody: () => ({ snapshot: () => ({ health: 20, food: 20, emptySlots: 10 }) }),
    getPolicy: () => ({}),
  });
  const lateRes = await multiSegTimeout.start({ playbook: 'gather', params: { item: 'coal', net_gain: 5 } }, { dispatch: async () => ({}) }).done;
  assert.equal(dispatchCount, 1);
  assert.equal(lateRes.state, 'error');
  assert.equal(lateRes.error.code, 'TIMEOUT');
  assert.ok(seg2WallMs[0] > 0 && seg2WallMs[0] <= 45);

  // 3. P1-14: Multi-segment diagnostic stderr & compactEligible=false from earlier segment preserved across clean recovery & completion.
  const diagRow = '{"id":"mc.window","error":{"code":"WINDOW_ERR","message":"closed unexpectedly"}}';
  const cleanRow = '{"id":"mc.dig","obtained":2,"effects":"confirmed"}';
  const longCleanSpam = Array.from({ length: 400 }, (_, idx) => JSON.stringify({ id: 'mc.move', step: idx, effects: 'confirmed' })).join('\n');
  let diagAttempt = 0;
  const diagRunner = {
    async run(opts) {
      diagAttempt += 1;
      if (opts.playbook === 'gather' && diagAttempt === 1) {
        return Object.defineProperty({
          state: 'ok',
          elapsed_ms: 5,
          api_calls: 2,
          effects: 'confirmed',
          stdout: '',
          stderr: `${cleanRow}\n${diagRow}`,
          returned: { status: 'need_tool', needed_tool: 'stone_pickaxe', remaining: 4 },
          truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
        }, 'compactEligible', { value: false });
      }
      if (opts.playbook === 'sustain') {
        return Object.defineProperty({
          state: 'ok',
          elapsed_ms: 5,
          api_calls: 2,
          effects: 'confirmed',
          stdout: '',
          stderr: `${cleanRow}\n${longCleanSpam}`,
          returned: { status: 'ok', remaining: 0 },
          truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
        }, 'compactEligible', { value: true });
      }
      return Object.defineProperty({
        state: 'ok',
        elapsed_ms: 5,
        api_calls: 2,
        effects: 'confirmed',
        stdout: '',
        stderr: `${cleanRow}\n{"id":"mc.dig","obtained":4,"effects":"confirmed"}`,
        returned: { status: 'ok', confirmed: { iron_ore: 4 }, remaining: 0 },
        truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
      }, 'compactEligible', { value: true });
    },
  };
  const { core: diagCore } = await createM3CTestCore(t, { runner: diagRunner, coreOpts: { desktopCompact: true } });
  const diagRes = await diagCore.call('run_script', {
    playbook: 'gather',
    params: { item: 'iron_ore', net_gain: 4 },
    request_id: 'r1d-p1-14-diag',
  });
  assert.equal(diagRes.state, 'ok');
  assert.match(diagRes.stderr, /mc\.window/);
  assert.match(diagRes.stderr, /WINDOW_ERR/);
  const diagStatus = await diagCore.call('status', { job_id: diagRes.job_id });
  assert.match(diagStatus.stderr, /WINDOW_ERR/);
  // Duplicate clean rows are coalesced once.
  const rawMissionRes = await diagCore.missionSupervisor.start({
    playbook: 'gather',
    params: { item: 'iron_ore', net_gain: 4 },
  }, { dispatch: async () => ({}) }).done;
  diagAttempt = 0;
  const rawMission2 = await diagCore.missionSupervisor.start({
    playbook: 'gather',
    params: { item: 'iron_ore', net_gain: 4 },
  }, { dispatch: async () => ({}) }).done;
  assert.equal(rawMission2.compactEligible, false);
  assert.equal(rawMission2.stderr.split('\n').filter((l) => l === cleanRow).length, 1);
  assert.ok(rawMission2.stderr.includes(diagRow));
  assert.ok(rawMissionRes);

  // 4. P1-7: stop(completedJobA) while Job B is active does NOT halt stopLatch or stop B, and Tier-1 factual query keeps B running without Tier-2 boilerplate.
  let jobBTask = null;
  let jobBStopped = false;
  const p17Body = new FakeBodyAdapter({ position: { x: 1, y: 64, z: 1 } });
  const p17Core = new DaemonCore({
    body: p17Body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    ownerAckCooldownMs: 0,
    syncWaitMs: 10,
    runner: {
      start(code) {
        if (code === 'job-a') {
          return { done: Promise.resolve({ state: 'ok', effects: 'confirmed', returned: 'A' }), stop() {} };
        }
        jobBTask = Promise.withResolvers();
        return {
          done: jobBTask.promise,
          stop() {
            jobBStopped = true;
            jobBTask.resolve({ state: 'stopped', effects: 'confirmed' });
          },
        };
      },
    },
  });
  t.after(async () => {
    jobBTask?.resolve({ state: 'ok', effects: 'confirmed' });
    await p17Core.close();
  });
  await p17Core.call('connect', { profile: 'local' });
  const jobA = await p17Core.call('run_script', { code: 'job-a', request_id: 'r1d-job-a' });
  assert.equal(jobA.state, 'ok');
  const jobBStart = await p17Core.call('run_script', { code: 'job-b', request_id: 'r1d-job-b' });
  assert.equal(jobBStart.state, 'running');
  p17Body.playerChat('Alex', '你在哪？');
  assert.equal(p17Body.chatLines.length, 1);
  const genBefore = p17Core.stopLatch.stopGeneration;

  const stopAReceipt = await p17Core.call('stop', { job_id: jobA.job_id });
  assert.equal(stopAReceipt.job_id, jobA.job_id);
  assert.equal(stopAReceipt.returned, 'A');
  assert.equal(p17Core.stopLatch.stopGeneration, genBefore);
  assert.equal(p17Core.stopLatch.halted, false);
  assert.equal(p17Core.active?.id, jobBStart.job_id);
  assert.equal(jobBStopped, false);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(p17Body.chatLines.length, 1);

  const stopBRes = await p17Core.call('stop', { job_id: jobBStart.job_id });
  assert.equal(stopBRes.state, 'stopping');
  assert.equal(p17Core.stopLatch.stopGeneration, genBefore + 1);
  assert.equal(jobBStopped, true);

  // 5. P2-7: "还有多少血？" returns actual vitals (not empty inventory), while "包里还有多少铁？" returns inventory.
  let p27Clock = 10_000;
  const p27Body = new FakeBodyAdapter({ inventory: {} });
  const origP27Snap = p27Body.snapshot.bind(p27Body);
  p27Body.snapshot = () => ({ ...origP27Snap(), health: 14, food: 16 });
  const p27Core = new DaemonCore({
    body: p27Body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    commandPolicy: new CommandPolicy({ clock: () => (p27Clock += 1000) }),
    ownerAckCooldownMs: 0,
  });
  t.after(() => p27Core.close());
  p27Core.ownerChat.clock = () => p27Clock;
  await p27Core.call('connect', { profile: 'local' });

  p27Body.playerChat('Alex', '还有多少血？');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(p27Body.chatLines.length, 1);
  assert.match(p27Body.chatLines[0], /血量 14\/20/);
  assert.doesNotMatch(p27Body.chatLines[0], /背包目前是空的/);

  p27Body.playerChat('Alex', '包里还有多少铁？');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(p27Body.chatLines.length, 2);
  assert.match(p27Body.chatLines[1], /包里暂时没有铁/);

  p27Body.playerChat('Alex', '饱食度还有多少？');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(p27Body.chatLines.length, 3);
  assert.match(p27Body.chatLines[2], /饱食 16\/20/);

  // 6a. P1-15: RuntimeStateTracker keepalive never stamps live changed inventory onto an already-used rev.
  const tracker = new RuntimeStateTracker({ desktopCompact: true });
  const r1 = tracker.render({
    position: { dimension: 'overworld', pos: { x: 0, y: 64, z: 0 } },
    vitals: { health: 20, food: 20 },
    inventory: { stick: 1 },
    effects: [],
    nearby: [],
    active_job: 'job-1',
  });
  assert.match(r1, /\brev="1"/);

  const rKeepalive = tracker.render({
    position: { dimension: 'overworld', pos: { x: 0, y: 64, z: 0 } },
    vitals: { health: 20, food: 20 },
    inventory: { stick: 1, diamond: 5 },
    effects: [],
    nearby: [],
    active_job: 'job-1',
  }, { baseRev: 1, isAutoBase: true, keepalive: true });
  assert.match(rKeepalive, /\brev="1" base_rev="1"\/>$/);
  assert.match(tracker.lastRenderMeta.fullText, /\brev="1"/);
  assert.doesNotMatch(tracker.lastRenderMeta.fullText, /diamond/);
  assert.match(tracker.lastRenderMeta.fullText, /"stick":1/);

  const rNext = tracker.render({
    position: { dimension: 'overworld', pos: { x: 0, y: 64, z: 0 } },
    vitals: { health: 20, food: 20 },
    inventory: { stick: 1, diamond: 5 },
    effects: [],
    nearby: [],
    active_job: null,
  }, { baseRev: 1, isAutoBase: true });
  assert.match(rNext, /\brev="2" base_rev="1"/);
  assert.match(rNext, /"diamond":"\+5\(5\)"/);
  assert.match(tracker.lastRenderMeta.fullText, /\brev="2"/);
  assert.match(tracker.lastRenderMeta.fullText, /"diamond":5/);
});

test('W3-3: 2-axis StopLatch (stop vs targeted stop(job_id) vs local in-game owner halt & fence)', async (t) => {
  let task;
  let stoppedCalls = 0;
  const runner = {
    start() {
      task = Promise.withResolvers();
      return {
        done: task.promise,
        stop() {
          stoppedCalls++;
          task.resolve({ state: 'stopped', effects: 'confirmed' });
        },
      };
    },
  };
  const body = new FakeBodyAdapter({ position: { x: 10, y: 64, z: 10 } });
  let stopControlsCalls = 0;
  body.stopControls = () => { stopControlsCalls++; return true; };
  const owners = new OwnerRegistry({ owners: ['Alex'] });
  const core = new DaemonCore({ body, owners, runner, syncWaitMs: 5, ownerAckCooldownMs: 0 });
  t.after(async () => {
    task?.resolve({ state: 'ok', effects: 'confirmed' });
    await core.close();
  });
  await core.call('connect', { profile: 'local' });

  // 1. Targeted stop({ job_id }) on active job calls cancelTask() without halting StopLatch.
  const j1 = await core.call('run_script', { code: 'job1', request_id: 'w33-targeted-1' });
  assert.equal(j1.state, 'running');
  core._setWorkAnchor({ x: 10, y: 64, z: 10 });
  const genBefore = core.stopLatch.stopGeneration;
  const targetedStop = await core.call('stop', { job_id: j1.job_id });
  assert.equal(targetedStop.state, 'stopping');
  await core.jobs.get(j1.job_id).done;
  assert.equal(core.stopLatch.halted, false);
  assert.equal(core.stopLatch.stopGeneration, genBefore + 1);
  assert.equal(core.reflex.getAnchor('work'), null);
  assert.equal(core.handoverSince, null);

  // Finished job_id stays read-only receipt and does NOT bump stopGeneration.
  const genAfter = core.stopLatch.stopGeneration;
  const readOnlyReceipt = await core.call('stop', { job_id: j1.job_id });
  assert.equal(readOnlyReceipt.job_id, j1.job_id);
  assert.equal(core.stopLatch.stopGeneration, genAfter);

  // 2. Local in-game owner stop ("先停一下过来") halts synchronously, emits owner_halt, sends NO chat, fences stale run_script.
  const j2 = await core.call('run_script', { code: 'job2', request_id: 'w33-owner-halt-1' });
  assert.equal(j2.state, 'running');
  core._setWorkAnchor({ x: 12, y: 64, z: 12 });
  const beforeHaltSeq = core.events.seq;
  body.playerChat('Alex', '先停一下过来');
  assert.equal(core.stopLatch.halted, true);
  assert.equal(core.stopLatch.haltOrigin, 'owner_chat');
  const haltQuerySeq = core.stopLatch.haltQuerySeq;
  assert.ok(Number.isSafeInteger(haltQuerySeq) && haltQuerySeq > beforeHaltSeq);
  assert.equal(body.chatLines.length, 0, 'owner halt must send NO unsolicited chat');
  assert.equal(core.reflex.getAnchor('work'), null);
  const haltEvents = core.events.read(beforeHaltSeq).events;
  assert.ok(haltEvents.some((e) => e.type === 'owner_halt' && e.query_seq === haltQuerySeq));
  await core.jobs.get(j2.job_id).done;

  // Unacknowledged run_script is fenced with INTERRUPTED + reason='owner_halt_unacknowledged'.
  await assert.rejects(
    core.call('run_script', { code: 'stale', request_id: 'w33-stale-after-halt' }),
    (err) => err?.code === E.INTERRUPTED && err?.details?.reason === 'owner_halt_unacknowledged' && err?.details?.halt_query_seq === haltQuerySeq,
  );
  await assert.rejects(core.call('run_script',{code:'stale',request_id:'w33-halt-delivered-only'},{
    deliveredQuerySeqs:[haltQuerySeq],
  }),{code:E.INTERRUPTED});
  assert.equal(core.stopLatch.halted, true);

  // Acknowledging halt_query_seq unlocks run_script and resumes autonomy!
  const resumedCall = core.call('run_script', { code: 'after-ack', request_id: 'w33-after-ack', processed_after: haltQuerySeq });
  await new Promise((r) => setImmediate(r));
  assert.equal(core.stopLatch.halted, false);
  assert.equal(core.stopLatch.haltOrigin, 'none');
  assert.equal(core.stopLatch.haltQuerySeq, null);
  task.resolve({ state: 'ok', effects: 'confirmed' });
  assert.equal((await resumedCall).state, 'ok');

  // 3. Negations and idioms MUST NOT trigger local halt.
  for (const safePhrase of ['别停', '先别停手', '停雨了', '怎么停了？', "don't stop"]) {
    body.playerChat('Alex', safePhrase);
    assert.equal(core.stopLatch.halted, false, `must not halt on "${safePhrase}"`);
  }

  // 4. Directly appended unread stop query in EventLog engages stopLatch and returns owner_stop_pending.
  const directStop = core.events.append('query', { name: 'Alex', text: '别挖了停手', local_acked: false });
  const stopPendingRes = await core.call('run_script', {
    code: 'should-not-start',
    request_id: 'w33-direct-stop-pending',
    processed_after: directStop.seq - 1,
  });
  assert.equal(stopPendingRes.state, 'stopped');
  assert.equal(stopPendingRes.reason, 'owner_stop_pending');
  assert.equal(stopPendingRes.owner_query_pending, directStop.seq);
  assert.equal(core.stopLatch.halted, true);
  assert.ok(stoppedCalls >= 2 && stopControlsCalls >= 1);
});

test('W3-3: OwnerChatController Tier-1 atomic replies, resource filtering, Chinese names, brain liveness, SPAWNING queue, ambient & micro-expressions', async (t) => {
  let fakeNow = 100_000;
  const body = new FakeBodyAdapter({
    position: { x: 80, y: 64, z: 0 },
    inventory: { diamond: 2, diamond_pickaxe: 1, diamond_chestplate: 1, raw_iron: 5, oak_log: 3 },
  });
  body.heldItem = 'iron_pickaxe';
  body.armor = { 'off-hand': 'shield', head: 'iron_helmet', torso: 'iron_chestplate' };
  body.entities = [{ id: 42, name: 'Alex', username: 'Alex', type: 'player', pos: { x: 82, y: 64, z: 0 } }];

  const companionMetrics = [];
  const owners = new OwnerRegistry({ owners: ['Alex'] });
  const core = new DaemonCore({
    body,
    owners,
    profileMeta: new Map([['local', {
      name: 'local',
      baseAnchor: { x: 0, y: 64, z: 0, dimension: 'overworld', radius: 24 },
    }]]),
    commandPolicy: new CommandPolicy({ clock: () => (fakeNow += 1000) }),
    ownerAckCooldownMs: 0,
    clientLivenessWindowMs: 500,
    standbyCooldownMs: 60_000,
    ambientCooldownMs: 45_000,
    ownerAwayThresholdMs: 60_000,
  });
  core.ownerChat.clock = () => fakeNow;
  core.metrics.recordCompanionChat = (entry) => companionMetrics.push(entry);
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });
  body.setBlock({ x: 82, y: 64, z: 2 }, 'chest');
  body.setContainer({ x: 82, y: 64, z: 2 }, { 0: { name: 'iron_pickaxe', count: 1 }, 1: { name: 'cobblestone', count: 16 } });

  // 1. Atomic Tier-1 replies (synchronous local_acked: true + local_ack_text on EventLog before any await!).
  const tier1Checks = [
    { q: '你到哪了没看到你', match: /\(80, 64, 0\)/ },
    { q: '回来了吗', match: /还没到家.*80 格/ },
    { q: '挖了多少铁', match: /粗铁 5/, forbid: /raw_iron/ },
    { q: '包里有多少钻石', match: /钻石共 2 个（钻石 2）/, forbid: /diamond_pickaxe|diamond_chestplate|钻石镐|钻石胸甲/ },
    { q: '身上穿什么装备', match: /主手拿着铁镐.*副手拿着盾牌.*铁头盔、铁胸甲/, forbid: /iron_pickaxe|shield/ },
    { q: '箱子里有铁镐吗', match: /上次开箱看到.*\(82, 64, 2\).*铁镐 1个/ },
    { q: '找到没', match: /空闲/ },
    { q: '在吗', match: /在呢/ },
  ];
  for (const { q, match, forbid } of tier1Checks) {
    const beforeLen = body.chatLines.length;
    body.playerChat('Alex', q);
    // Synchronous atomic check — zero setTimeout needed!
    assert.equal(body.chatLines.length, beforeLen + 1, `Tier-1 failed to reply synchronously for "${q}"`);
    const line = body.chatLines.at(-1);
    assert.match(line, match, `unexpected Tier-1 reply for "${q}": ${line}`);
    if (forbid) assert.doesNotMatch(line, forbid, `forbidden content in "${q}": ${line}`);
    const ev = core.events.rows.at(-1).event;
    assert.equal(ev.type, 'query');
    assert.equal(ev.local_acked, true, `atomic local_acked missing for "${q}"`);
    assert.equal(ev.local_ack_text, line, `atomic local_ack_text mismatch for "${q}"`);
  }
  assert.ok(body.expressions.some((e) => e.kind === 'turn' && e.entityId === 42), 'owner chat should trigger lightweight turn micro-expression');

  // Home check when inside baseAnchor radius!
  body.pos = { x: 5, y: 64, z: 0 };
  body.playerChat('Alex', '回来了吗');
  assert.match(body.chatLines.at(-1), /已经回到家附近/);

  // Stale slotSnapshot notes staleness.
  const origSlotSnap = body.slotSnapshot.bind(body);
  body.slotSnapshot = () => ({ ...origSlotSnap(), stale: true });
  body.playerChat('Alex', '包里有多少钻石');
  assert.match(body.chatLines.at(-1), /滞后/);
  body.slotSnapshot = origSlotSnap;

  // 2. Directives emit zero delayed boilerplate even without recent client polls; Tier-1 factual queries still reply immediately.
  core._lastClientToolAt = fakeNow - 20_000;
  const lenBeforeIdle = body.chatLines.length;
  body.playerChat('Alex', '去帮我挖点铁矿');
  assert.equal(body.chatLines.length, lenBeforeIdle, 'imperative directive must not reply synchronously');
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(body.chatLines.length, lenBeforeIdle, 'directive must not emit delayed Tier-2 boilerplate');
  assert.equal(companionMetrics.filter((m) => m.kind === 'suppressed_no_listener').length, 0);
  // Tier-1 factual STILL replies immediately even when brain has been silent!
  body.playerChat('Alex', '在吗');
  assert.equal(body.chatLines.length, lenBeforeIdle + 1);

  // 3. Subsequent non-factual directives stay quiet locally rather than spamming boilerplate.
  core._lastClientToolAt = fakeNow;
  const lenBeforeTier2 = body.chatLines.length;
  body.playerChat('Alex', '帮我修一下围墙');
  body.playerChat('Alex', '再去整理一下农田');
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(body.chatLines.length, lenBeforeTier2);

  // 4. Chat during SPAWNING is preserved in EventLog immediately and flushes local ack on READY!
  const spawnGate = Promise.withResolvers();
  body.waitForSpawn = () => spawnGate.promise;
  body.emit('lifecycle', { epoch: core.epoch, type: 'respawn' });
  await new Promise((r) => setImmediate(r));
  assert.equal(core.state, 'spawning');
  const lenDuringSpawn = body.chatLines.length;
  body.playerChat('Alex', '你在哪？');
  const spawnEv = core.events.rows.at(-1).event;
  assert.equal(spawnEv.type, 'query');
  assert.equal(spawnEv.text, '你在哪？');
  assert.equal(spawnEv.local_acked, false, 'must defer chat output while SPAWNING');
  assert.equal(body.chatLines.length, lenDuringSpawn);
  spawnGate.resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(core.state, 'ready');
  assert.equal(body.chatLines.length, lenDuringSpawn + 1);
  assert.equal(core.events.rows.find((r) => r.event.seq === spawnEv.seq).event.local_acked, true);

  // 5. 0-token ambient reactions obey 45s cooldown, away>60s rule, wave micro-expression, and opt-out.
  fakeNow += LIMITS.SAY_MIN_INTERVAL_MS;
  const lenBeforeAmb = body.chatLines.length;
  body.emit('environment', { epoch: core.epoch, type: 'owner_near', player: 'Alex', entityId: 42, awayMs: 70_000, text: 'owner_near: Alex' });
  await Promise.resolve();
  assert.equal(body.chatLines.length, lenBeforeAmb + 1);
  assert.ok(body.expressions.some((e) => e.kind === 'wave' && e.entityId === 42));
  // Within 45s cooldown: weather remark suppressed.
  fakeNow += 10_000;
  body.emit('environment', { epoch: core.epoch, type: 'weather', weather: 'rain', prev: 'clear', text: 'weather: clear -> rain' });
  await Promise.resolve();
  assert.equal(body.chatLines.length, lenBeforeAmb + 1);
  // After 45s cooldown: dusk fires once per cycle; subsequent night in same cycle stays quiet.
  fakeNow += 46_000;
  body.emit('environment', { epoch: core.epoch, type: 'dayPhase', dayPhase: 'dusk', prev: 'day', text: 'dayPhase: day -> dusk' });
  await Promise.resolve();
  assert.equal(body.chatLines.length, lenBeforeAmb + 2);
  fakeNow += 50_000;
  body.emit('environment', { epoch: core.epoch, type: 'dayPhase', dayPhase: 'night', prev: 'dusk', text: 'dayPhase: dusk -> night' });
  await Promise.resolve();
  assert.equal(body.chatLines.length, lenBeforeAmb + 2, 'dusk/night ambient remark fires only once per cycle');
  // Opt-out via profile ambientChat: false silences ambient chat completely.
  core.profileMeta.get('local').ambientChat = false;
  fakeNow += 50_000;
  body.emit('environment', { epoch: core.epoch, type: 'weather', weather: 'thunder', prev: 'clear', text: 'weather: clear -> thunder' });
  await Promise.resolve();
  assert.equal(body.chatLines.length, lenBeforeAmb + 2);
});

test('W3-3: get_events double-wake suppression & combat/vital_trapped wakeup, ActionArbiter.suspend fast path, custom code globalThis.lib, and daemon hooks', async (t) => {
  const body = new FakeBodyAdapter();
  const owners = new OwnerRegistry({ owners: ['Alex'] });
  const core = new DaemonCore({ body, owners, ownerAck: false, ambientChat: false });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // 1. get_events suppresses double-wake for repliedQuerySeqs & _delivered_query_seqs, while wait_s=0 returns them.
  const cursor1 = core.events.seq;
  body.playerChat('Alex', '在干嘛');
  const q1Seq = core.events.seq;
  await core.call('say', { text: '在巡逻。', request_id: 'w33-reply-1', reply_to: q1Seq });
  let wokeReplied = false;
  const waitReplied = core.call('get_events', { after: cursor1, wait_s: 5 }).then((r) => { wokeReplied = true; return r; });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(wokeReplied, false, 'already replied query must not double-wake blocking get_events');

  // COMBAT_DEFENSE (tier 30) wakes blocking get_events immediately!
  core.events.append('reflex', { action: 'mc.attack', tier: AUTONOMY_TIERS.COMBAT_DEFENSE, outcome: 'ok' });
  const combatPage = await waitReplied;
  assert.ok(combatPage.events.some((e) => e.type === 'reflex' && e.tier === AUTONOMY_TIERS.COMBAT_DEFENSE));

  // _delivered_query_seqs also suppresses double-wake; THREAT_RESPONSE (tier 20) wakes!
  const cursor2 = core.events.seq;
  body.playerChat('Alex', '看一下');
  const q2Seq = core.events.seq;
  let wokeDelivered = false;
  const waitDelivered = core.call('get_events', { after: cursor2, wait_s: 5 }, { deliveredQuerySeqs: [q2Seq] })
    .then((r) => { wokeDelivered = true; return r; });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(wokeDelivered, false, 'delivered query seq must not double-wake blocking get_events');
  // wait_s=0 still returns all events!
  const zeroPage = await core.call('get_events', { after: cursor2, wait_s: 0 }, { deliveredQuerySeqs: [q2Seq] });
  assert.ok(zeroPage.events.some((e) => e.seq === q2Seq));
  // vital_trapped event from body appends non-noise entry and wakes get_events!
  body.emit('vital_trapped', { epoch: core.epoch, hazard: 'drowning', oxygen: 2, pos: { x: 1, y: 50, z: 1 } });
  const trappedPage = await waitDelivered;
  assert.ok(trappedPage.events.some((e) => e.type === 'vital_trapped' && e.hazard === 'drowning'));

  // 2. ActionArbiter.suspend() fast path (<200ms, calls releaseControlKeys({ abortDig: true }) without stopControls).
  const arbBody = new FakeBodyAdapter();
  arbBody.connect('local', 1);
  let releaseCalls = [];
  let stopControlsCalls = 0;
  arbBody.releaseControlKeys = (opts) => { releaseCalls.push(opts); return true; };
  arbBody.stopControls = () => { stopControlsCalls++; return true; };
  const arbiter = new ActionArbiter(arbBody, { cleanupMs: 500 });
  const fastLease = arbiter.acquire('fast-job', 1);
  const fastStarted = Promise.withResolvers();
  const fastExec = arbiter.execute(fastLease, true, (ctx) => {
    fastStarted.resolve();
    return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => {
      setTimeout(() => reject(new ContractError(E.INTERRUPTED, 'fast abort', { details: { dispatch: 'notSent' } })), 5);
    }, { once: true }));
  });
  await fastStarted.promise;
  const t0 = Date.now();
  const okFast = await arbiter.suspend(fastLease);
  const elapsedFast = Date.now() - t0;
  assert.equal(okFast, true);
  assert.ok(elapsedFast < 200, `expected suspend fast path <200ms, got ${elapsedFast}ms`);
  assert.deepEqual(releaseCalls, [{ abortDig: true }, { abortDig: true }]);
  assert.equal(stopControlsCalls, 0);
  assert.equal(arbiter.resume(fastLease), true);
  await fastExec;
  arbiter.release(fastLease);

  // Fallback to stopControls() when pending does not settle within 150ms.
  const slowLease = arbiter.acquire('slow-job', 1);
  const slowStarted = Promise.withResolvers();
  const slowHold = Promise.withResolvers();
  const slowExec = arbiter.execute(slowLease, true, () => {
    slowStarted.resolve();
    return slowHold.promise;
  });
  await slowStarted.promise;
  arbBody.stopControls = () => { stopControlsCalls++; slowHold.resolve({ status: 'ok', effects: 'confirmed' }); return true; };
  const okSlow = await arbiter.suspend(slowLease);
  assert.equal(okSlow, true);
  assert.equal(stopControlsCalls, 1);
  arbiter.resume(slowLease);
  await slowExec;
  arbiter.release(slowLease);

  // 3. Custom code receives globalThis.lib (includePlaybooks: true).
  const libRes = await core.call('run_script', {
    request_id: 'w33-custom-code-lib',
    processed_after: core.events.seq,
    code: 'return { hasLib: typeof globalThis.lib === "object" && typeof globalThis.lib.run === "function" };',
  });
  assert.equal(libRes.state, 'ok');
  assert.equal(libRes.returned?.hasLib, true);

  // 4. mc.attack catch path records err.details.combatWeaponSwaps; runReflex forwards bypassWorkLeash & urgentRetreat; fall-water onPreempt revokes lower-tier lease.
  const capturedReflexCtx = [];
  body.execute = (id, _args, ctx) => {
    if (id === 'mc.attack') {
      throw new ContractError(E.OUT_OF_REACH, 'blocked after swap', { details: { combatWeaponSwaps: 2 } });
    }
    capturedReflexCtx.push({ id, bypassWorkLeash: ctx.bypassWorkLeash, urgentRetreat: ctx.urgentRetreat });
    return { status: 'ok', effects: 'confirmed' };
  };
  const attackRes = await core.call('run_script', {
    request_id: 'w33-attack-catch-swaps',
    processed_after: core.events.seq,
    code: 'try { await mc.attack({ target: "zombie" }); } catch (e) { return e.code; }',
  });
  assert.equal(attackRes.returned, 'OUT_OF_REACH');
  assert.ok(core.metricsSnapshot().smoothness.loot_and_combat.combat_weapon_swaps >= 2);

  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    id: 'mc.move',
    args: { awayFrom: { x: 5, y: 64, z: 5 }, distance: 8, route: 'safe' },
    bypassWorkLeash: true,
    urgentRetreat: true,
    safeOnly: true,
  });
  assert.equal(capturedReflexCtx[0].bypassWorkLeash, true);
  assert.equal(capturedReflexCtx[0].urgentRetreat, true);

  // Fall-water preempt hook revokes lower-tier lease asynchronously.
  body.setAutonomyPolicy({ autoDefend: true, fallWaterReflex: true });
  const idleLease = core.arbiter.acquire('idle-fall', core.epoch, AUTONOMY_TIERS.IDLE_AUTONOMY);
  assert.equal(body.requestFallWaterPreempt({ epoch: core.epoch, fallDistance: 4.5 }), true);
  await core.arbiter.waitUntilClear();
  assert.equal(idleLease.signal.aborted, true);
  assert.equal(core.arbiter.lease, null);

  // 5. Preserve the actual worker return and its own truncation count.
  const previewCore = new DaemonCore({
    body: new FakeBodyAdapter(),
    desktopCompact: true,
    runner: {
      start: () => ({
        done: Promise.resolve({
          state: 'ok',
          elapsed_ms: 10,
          api_calls: 1,
          effects: 'confirmed',
          stdout: '',
          stderr: '',
          returned: 'x'.repeat(3000),
          truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 500 },
        }),
        stop() {},
      }),
    },
  });
  t.after(() => previewCore.close());
  await previewCore.call('connect', { profile: 'local' });
  const truncRes = await previewCore.call('run_script', { code: 'return 1', request_id: 'w33-worker-trunc' });
  assert.equal(truncRes.returned,'x'.repeat(3000));
  assert.equal(truncRes.truncated.returned_chars,500);
  assert.equal('returned_preview' in truncRes,false);
});

test('W3-3: RuntimeStateTracker keepalive emits HP 20->5 delta without incrementing autoDeltaCount, compact equipment (eq), and named ground drops', () => {
  const tracker = new RuntimeStateTracker({ desktopCompact: true });
  const baseState = {
    position: { dimension: 'overworld', pos: { x: 0, y: 64, z: 0 } },
    vitals: { health: 20, food: 20 },
    equipment: { hand: 'iron_pickaxe', offhand: 'shield', head: 'iron_helmet', torso: null, legs: null, feet: null },
    inventory: { stick: 2 },
    effects: [],
    nearby: [
      { id: 1, name: 'zombie', type: 'mob', pos: { x: 0, y: 64, z: -4 } },
      { id: 2, name: 'Alex', type: 'player', pos: { x: 3, y: 64, z: 0 } },
      { id: 3, name: 'item', type: 'object', item: 'diamond', count: 2, pos: { x: 0, y: 65, z: 3 } },
      { id: 4, name: 'item', type: 'object', item: 'iron_ingot', count: 1, pos: { x: 2, y: 64, z: 2 } },
      { id: 5, name: 'item', type: 'object', item: 'cooked_beef', count: 4, pos: { x: -2, y: 64, z: 0 } },
      { id: 6, name: 'item', type: 'object', item: 'gold_ingot', count: 3, pos: { x: -5, y: 64, z: 0 } },
      { id: 7, name: 'item', type: 'object', item: 'cobblestone', count: 12, pos: { x: 1, y: 64, z: 1 } },
      { id: 8, name: 'item', type: 'object', item: 'dirt', count: 4, pos: { x: 1, y: 64, z: -1 } },
    ],
    active_job: 'job-1',
  };

  // 1. Anchor includes compact equipment (non-null slots only) & named ground drops (top 3 high-value promoted, rest named in sum!).
  const r1 = tracker.render(baseState);
  assert.match(r1, /\brev="1"/);
  const body1 = JSON.parse(r1.match(/>(.*)<\/runtime_state>/)[1]);
  assert.deepEqual(body1.eq, { h: 'iron_pickaxe', o: 'shield', hd: 'iron_helmet' });
  const dropEntries = body1.n.filter((x) => Array.isArray(x) && typeof x[0] === 'string' && x[0].startsWith('drop:'));
  assert.equal(dropEntries.length, 3, 'must promote at most 3 high-value drops');
  assert.ok(dropEntries.some((d) => d[0] === 'drop:cooked_beef×4'));
  assert.ok(dropEntries.some((d) => d[0] === 'drop:iron_ingot'));
  assert.ok(dropEntries.some((d) => d[0] === 'drop:diamond×2' && d.includes('dy:1')));
  const sumEntry = body1.n.find((x) => x && typeof x === 'object' && 'sum' in x);
  assert.ok(sumEntry);
  assert.match(sumEntry.sum, /cobblestone×12/);
  assert.match(sumEntry.sum, /dirt×4/);
  assert.match(sumEntry.sum, /gold_ingot×3/);
  assert.doesNotMatch(sumEntry.sum, /\bitem×/);

  // 2. Keepalive with HP 20 -> 5 advances rev, emits compact {"v":{"hp":5}}, and does NOT increment autoDeltaCount!
  const beforeAutoCount = tracker.autoDeltaCount;
  const rHpDrop = tracker.render(
    { ...baseState, vitals: { health: 5, food: 20 } },
    { baseRev: 1, isAutoBase: true, keepalive: true },
  );
  assert.match(rHpDrop, /\brev="2" base_rev="1">{"v":{"hp":5}}<\/runtime_state>$/);
  assert.equal(tracker.autoDeltaCount, beforeAutoCount);

  // 3. Equipment delta emits only changed slots with null on unequip!
  const rEqDelta = tracker.render(
    {
      ...baseState,
      vitals: { health: 5, food: 20 },
      equipment: { hand: 'diamond_sword', offhand: null, head: 'iron_helmet', torso: null, legs: null, feet: null },
    },
    { baseRev: 2, isAutoBase: true, keepalive: true },
  );
  assert.match(rEqDelta, /\brev="3" base_rev="2"/);
  const eqDeltaBody = JSON.parse(rEqDelta.match(/>(.*)<\/runtime_state>/)[1]);
  assert.deepEqual(eqDeltaBody, { eq: { h: 'diamond_sword', o: null } });
  assert.equal(tracker.autoDeltaCount, beforeAutoCount);
});

test('P1-2: targeted stop({ job_id }) on a reflex-paused job cancels cleanly without aborting the active survival reflex or calling stopControls()', async (t) => {
  const body = new FakeBodyAdapter({ position: { x: 0, y: 64, z: 0 } });
  let stopControlsCalls = 0;
  body.stopControls = () => {
    stopControlsCalls++;
    return true;
  };
  body.releaseControlKeys = () => true;

  const digStarted = Promise.withResolvers();
  const reflexStarted = Promise.withResolvers();
  const reflexGate = Promise.withResolvers();
  let reflexAborted = false;
  let reflexSawStopGenBefore = null;
  let reflexSawStopGenAfter = null;

  body.execute = (id, _args, ctx) => {
    if (id === 'mc.dig') {
      digStarted.resolve();
      return new Promise((_, reject) => {
        ctx.signal.addEventListener('abort', () => {
          reject(new ContractError(E.INTERRUPTED, 'dig paused', {
            details: { dispatch: 'notSent', effects: 'confirmed' },
          }));
        }, { once: true });
      });
    }
    if (id === 'mc.attack') {
      reflexSawStopGenBefore = body.stopGeneration;
      ctx.signal.addEventListener('abort', () => { reflexAborted = true; }, { once: true });
      reflexStarted.resolve();
      return reflexGate.promise.then(() => {
        reflexSawStopGenAfter = body.stopGeneration;
        if (ctx.signal.aborted) throw new ContractError(E.INTERRUPTED, 'reflex aborted');
        return { status: 'ok', killed: true, effects: 'confirmed' };
      });
    }
    return { status: 'ok', effects: 'confirmed' };
  };

  let runnerStopped = false;
  let runnerTask = null;
  let runnerDispatch = null;
  const runner = {
    start(_code, dispatch) {
      runnerDispatch = dispatch;
      runnerTask = Promise.withResolvers();
      // Start an active mining write on the body.
      const digCall = dispatch('mc.dig', { pos: { x: 1, y: 64, z: 0 } }).catch(() => {});
      return {
        done: runnerTask.promise,
        stop() {
          runnerStopped = true;
          digCall.finally(() => {
            runnerTask.resolve({ state: 'stopped', effects: 'confirmed', stdout: '', stderr: '', returned: null });
          });
        },
      };
    },
  };

  const core = new DaemonCore({ body, runner, syncWaitMs: 5 });
  t.after(async () => {
    reflexGate.resolve();
    runnerTask?.resolve({ state: 'stopped', effects: 'confirmed' });
    await core.close();
  });
  await core.call('connect', { profile: 'local' });

  const miningJob = await core.call('run_script', {
    request_id: 'p1-2-mining-job',
    code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } });',
  });
  assert.equal(miningJob.state, 'running');
  await digStarted.promise;

  // Trigger a defense reflex overlay that suspends the mining job.
  const reflexPromise = core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    id: 'mc.attack',
    args: { target: 'zombie' },
    targetId: 77,
  });
  await reflexStarted.promise;

  const activeReflexLease = core.arbiter.lease;
  const pausedMiningLease = core.arbiter.pausedLease;
  assert.ok(activeReflexLease && activeReflexLease.jobId === 'reflex');
  assert.ok(pausedMiningLease && pausedMiningLease.jobId === miningJob.job_id);
  assert.equal(activeReflexLease.signal.aborted, false);

  // Reset stopControls counter now that the reflex owns the body.
  stopControlsCalls = 0;

  // Targeted stop({ job_id }) must cancel ONLY the paused mining job and preserve the live survival reflex.
  const stopRes = await core.call('stop', { job_id: miningJob.job_id });
  assert.equal(stopRes.state, 'stopping');
  const miningReceipt = await core.jobs.get(miningJob.job_id).done;

  assert.equal(miningReceipt.state, 'stopped');
  assert.equal(runnerStopped, true);
  assert.equal(core.active, null);
  assert.equal(core.arbiter.pausedLease, null);
  assert.equal(core.stopLatch.halted, false);
  assert.equal(core.arbiter.lease, activeReflexLease);
  assert.equal(activeReflexLease.signal.aborted, false, 'active reflex lease must NOT be aborted by targeted stop({ job_id })');
  assert.equal(activeReflexLease.revoked, false);
  assert.equal(reflexAborted, false);
  assert.equal(stopControlsCalls, 0, 'global stopControls() must NOT be called when revoking a paused job with preserveOverlay');

  // Let the defense reflex finish cleanly.
  reflexGate.resolve();
  await reflexPromise;
  assert.equal(reflexSawStopGenAfter, reflexSawStopGenBefore, 'body.stopGeneration must not change mid-reflex');
  assert.equal(core.arbiter.lease, null);
  assert.equal(core.arbiter.pausedLease, null);
  assert.equal(core.arbiter.dirty, false);
  assert.ok(runnerDispatch);

  // Contrast: global stop() (without job_id) MUST abort an active reflex overlay and call stopControls().
  const reflex2Started = Promise.withResolvers();
  const reflex2Gate = Promise.withResolvers();
  let reflex2Aborted = false;
  body.execute = (id, _args, ctx) => {
    if (id === 'mc.attack') {
      ctx.signal.addEventListener('abort', () => {
        reflex2Aborted = true;
        reflex2Gate.reject(new ContractError(E.INTERRUPTED, 'global stop'));
      }, { once: true });
      reflex2Started.resolve();
      return reflex2Gate.promise;
    }
    return { status: 'ok', effects: 'confirmed' };
  };
  const reflex2Promise = core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now() + 10,
    tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    id: 'mc.attack',
    args: { target: 'skeleton' },
    targetId: 78,
  }).catch(() => {});
  await reflex2Started.promise;
  stopControlsCalls = 0;
  await core.call('stop');
  await reflex2Promise;
  assert.equal(reflex2Aborted, true);
  assert.ok(stopControlsCalls >= 1);
  assert.equal(core.stopLatch.halted, true);
});

test('F7 & S1: OwnerChat only marks local_acked: true after body.chat succeeds (reverts on async reject) and run_script uses contracts.normalizeRunScriptInvocation', async (t) => {
  const body = new FakeBodyAdapter({ position: { x: 12, y: 64, z: -4 } });
  const owners = new OwnerRegistry({ owners: ['Alex'] });
  const core = new DaemonCore({
    body,
    owners,
    ownerAck: true,
    ownerAckCooldownMs: 0,
    clientLivenessWindowMs: 60_000,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // S1: stale/unknown run_script argument (e.g. origin) is rejected via contracts.normalizeRunScriptInvocation + checkArgs.
  await assert.rejects(
    core.call('run_script', { code: 'return 1;', origin: 'legacy', request_id: 's1-bad-origin' }),
    { code: E.BAD_ARGUMENT },
  );

  // F7-1: Synchronous throw in body.chat must NOT mark query local_acked: true.
  const origChat = body.chat.bind(body);
  body.chat = () => { throw new Error('sync_chat_boom'); };
  body.playerChat('Alex', '你在哪？');
  const syncFailEv = core.events.rows.at(-1).event;
  assert.equal(syncFailEv.type, 'query');
  assert.equal(syncFailEv.local_acked, false);
  assert.equal(syncFailEv.local_ack_text, undefined);

  // The failed answer is still visible in the event feed, but does not interrupt the new job.
  const failedAckRun = await core.call('run_script', {
    code: 'return 1;',
    request_id: 'f7-failed-sync',
    processed_after: syncFailEv.seq - 1,
  });
  assert.equal(failedAckRun.state, 'ok');
  assert.equal(failedAckRun.pending_queries, undefined);
  const failedPage = await core.call('get_events', { after: syncFailEv.seq - 1, wait_s: 0 });
  const failedQuery = failedPage.events.find(event => event.seq === syncFailEv.seq);
  assert.equal(failedQuery.local_acked, false);
  assert.equal(failedQuery.local_ack_text, undefined);

  // F7-2: Missing body.chat must NOT mark query local_acked: true.
  body.chat = null;
  body.playerChat('Alex', '在吗');
  const missingChatEv = core.events.rows.at(-1).event;
  assert.equal(missingChatEv.type, 'query');
  assert.equal(missingChatEv.local_acked, false);
  assert.equal(missingChatEv.local_ack_text, undefined);

  // F7-3: Async Promise rejection in body.chat must revert local_acked to false and clear local_ack_text (Tier-1).
  body.chat = () => Promise.reject(new Error('async_chat_reject'));
  body.playerChat('Alex', '你在哪？');
  const asyncTier1Seq = core.events.rows.at(-1).event.seq;
  await new Promise((r) => setImmediate(r));
  const asyncTier1Ev = core.events.rows.find((r) => r.event.seq === asyncTier1Seq).event;
  assert.equal(asyncTier1Ev.local_acked, false);
  assert.equal(asyncTier1Ev.local_ack_text, undefined);

  // F7-4: Non-factual directive triggers zero Tier-2 body.chat calls even after grace window.
  core._lastClientToolAt = Date.now();
  let f7DirectiveChats = 0;
  body.chat = () => { f7DirectiveChats++; return Promise.resolve(); };
  body.playerChat('Alex', '帮我把墙补一下');
  const asyncTier2Seq = core.events.rows.at(-1).event.seq;
  await new Promise((r) => setTimeout(r, 60));
  const asyncTier2Ev = core.events.rows.find((r) => r.event.seq === asyncTier2Seq).event;
  assert.equal(f7DirectiveChats, 0);
  assert.equal(asyncTier2Ev.local_acked, false);
  assert.equal(asyncTier2Ev.local_ack_text, undefined);

  // F7-5: Once body.chat succeeds again, Tier-1 query IS marked local_acked: true (cooldown was not burned by failed sends).
  body.chat = origChat;
  body.playerChat('Alex', '你在哪？');
  const okEv = core.events.rows.at(-1).event;
  assert.equal(okEv.local_acked, true);
  assert.ok(typeof okEv.local_ack_text === 'string' && okEv.local_ack_text.length > 0);
});

test('R2F-2 R2-5: async body.chat keeps local_acked: false while Promise is pending, stays false on reject, and flips true only on resolve', async (t) => {
  let chatClock = Date.now();
  const body = new FakeBodyAdapter({ position: { x: 18, y: 64, z: -6 } });
  const owners = new OwnerRegistry({ owners: ['Alex'] });
  const core = new DaemonCore({
    body,
    owners,
    commandPolicy: new CommandPolicy({ clock: () => chatClock }),
    ownerAck: true,
    ownerAckCooldownMs: 5000,
    clientLivenessWindowMs: 60_000,
  });
  t.after(() => core.close());
  core.ownerChat.clock = () => chatClock;
  await core.call('connect', { profile: 'local' });

  const origChat = body.chat.bind(body);

  // 1. A pending Tier-1 reply does not end the receipt wait. Rejection clears it and restores cooldown.
  const rejectGate = Promise.withResolvers();
  body.chat = () => rejectGate.promise;
  body.playerChat('Alex', '你在哪？');
  const q1 = core.events.rows.at(-1).event;
  assert.equal(q1.type, 'query');
  assert.equal(q1.local_acked, false);
  assert.equal(q1.local_ack_text, undefined);

  const pendingExport1 = await core.call('run_script', {
    code: 'return 1;',
    request_id: 'r2-5-pending-reject',
    processed_after: q1.seq - 1,
  });
  assert.equal(pendingExport1.state, 'ok');
  assert.equal(pendingExport1.pending_queries, undefined);

  rejectGate.reject(new Error('chat_send_failed'));
  await new Promise((r) => setImmediate(r));
  const rejectedPage = await core.call('get_events', { after: q1.seq - 1, wait_s: 0 });
  const q1AfterReject = rejectedPage.events.find(event => event.seq === q1.seq);
  assert.equal(q1AfterReject.local_acked, false);
  assert.equal(q1AfterReject.local_ack_text, undefined);

  // 2. Tier-1 async pending Promise that resolves (cooldown reverted after reject!): false while pending, true after resolve.
  const resolveGate = Promise.withResolvers();
  body.chat = (line) => resolveGate.promise.then(() => { origChat(line); });
  body.playerChat('Alex', '你在哪？');
  const q2 = core.events.rows.at(-1).event;
  assert.equal(q2.local_acked, false);
  assert.equal(q2.local_ack_text, undefined);

  const pendingExport2 = await core.call('run_script', {
    code: 'return 1;',
    request_id: 'r2-5-pending-resolve-before',
    processed_after: q2.seq - 1,
  });
  assert.equal(pendingExport2.state, 'ok');
  assert.equal(pendingExport2.pending_queries, undefined);

  resolveGate.resolve();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  const q2AfterResolve = core.events.rows.find((r) => r.event.seq === q2.seq).event;
  assert.equal(q2AfterResolve.local_acked, true);
  assert.ok(typeof q2AfterResolve.local_ack_text === 'string' && q2AfterResolve.local_ack_text.length > 0);

  const settledExport2 = await core.call('run_script', {
    code: 'return 1;',
    request_id: 'r2-5-pending-resolve-after',
    processed_after: q2.seq - 1,
  });
  assert.equal(q2AfterResolve.local_answered,true);
  assert.equal(settledExport2.state,'ok');
  assert.equal(settledExport2.pending_queries,undefined);

  // 3. Non-factual directive emits zero delayed Tier-2 boilerplate even after grace window.
  core.ownerChat.ownerAckCooldownMs = 0;
  core._lastClientToolAt = Date.now();
  let tier2ChatCalled = false;
  body.chat = (line) => {
    tier2ChatCalled = true;
    return Promise.resolve().then(() => { origChat(line); });
  };
  body.playerChat('Alex', '帮我修一下屋顶');
  const q3 = core.events.rows.at(-1).event;
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(tier2ChatCalled, false);
  const q3Resolved = core.events.rows.find((r) => r.event.seq === q3.seq).event;
  assert.equal(q3Resolved.local_acked, false);
  assert.equal(q3Resolved.local_ack_text, undefined);

  // 4. flushDeferredSpawnAcks async pending Promise: false while pending, flips true on resolve.
  chatClock += core.ownerAckCooldownMs;
  const spawnGate = Promise.withResolvers();
  const deferredChatGate = Promise.withResolvers();
  let deferredChatCalled = false;
  body.waitForSpawn = () => spawnGate.promise;
  body.chat = (line) => {
    deferredChatCalled = true;
    return deferredChatGate.promise.then(() => { origChat(line); });
  };
  body.emit('lifecycle', { epoch: core.epoch, type: 'respawn' });
  await new Promise((r) => setImmediate(r));
  assert.equal(core.state, 'spawning');
  body.playerChat('Alex', '在吗');
  const q4 = core.events.rows.at(-1).event;
  assert.equal(q4.local_acked, false);
  spawnGate.resolve();
  await new Promise((r) => setImmediate(r));
  assert.equal(core.state, 'ready');
  assert.equal(deferredChatCalled, true);
  assert.equal(core.events.rows.find((r) => r.event.seq === q4.seq).event.local_acked, false);
  deferredChatGate.resolve();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(core.events.rows.find((r) => r.event.seq === q4.seq).event.local_acked, true);

  // 5. Synchronous body.chat still marks local_acked: true immediately without awaiting.
  chatClock += core.ownerAckCooldownMs;
  body.chat = origChat;
  body.playerChat('Alex', '在吗');
  const q5 = core.events.rows.at(-1).event;
  assert.equal(q5.local_acked, true);
  assert.ok(typeof q5.local_ack_text === 'string' && q5.local_ack_text.length > 0);
});

test('fast reflex admission, job reservation, rejection metrics, return intent, Tier-1 and enderman neutrality', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { raw_iron: 3, coal: 2, cobblestone: 12 }, position: { x: 10, y: 64, z: -5 } });
  const startOpts = [];
  let chatClock = Date.now();
  let runnerStarts = 0;
  const runner = {
    start: (_code, _dispatch, opts) => {
      runnerStarts++;
      startOpts.push(opts);
      return {
        done: Promise.resolve({ state: 'ok', effects: 'confirmed', returned: { snapshot: opts?.runtimeCtx?.snapshot ?? null } }),
        stop() {},
      };
    },
  };
  const core = new DaemonCore({
    body,
    runner,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    commandPolicy: new CommandPolicy({ clock: () => chatClock }),
    reflexAdmissionWaitMs: 50,
    ownerAckCooldownMs: 0,
  });
  t.after(() => core.close());
  core.ownerChat.clock = () => chatClock;
  await core.call('connect', { profile: 'local' });

  // 1a. Brief reflex clears within 50ms -> run_script waits and succeeds!
  const briefStarted = Promise.withResolvers();
  const briefGate = Promise.withResolvers();
  body.hasActiveHazard = (h) => h === 'lava';
  body.execute = (id) => {
    if (id === 'mc.move') {
      briefStarted.resolve();
      return briefGate.promise;
    }
    return { status: 'ok', effects: 'confirmed' };
  };
  const briefReflex = core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 12, y: 64, z: -5 }, route: 'safe' },
    hazard: 'lava',
    safeOnly: true,
  });
  await briefStarted.promise;
  setTimeout(() => briefGate.resolve({ status: 'ok', effects: 'confirmed' }), 15);
  const admitted = await core.call('run_script', { code: 'return 1;', request_id: 'w2b-brief-wait' });
  await briefReflex;
  assert.equal(admitted.state, 'ok');
  assert.equal(runnerStarts, 1);
  assert.equal(admitted.returned?.snapshot?.dimension, 'overworld');
  assert.deepEqual(admitted.returned?.snapshot?.pos, { x: 10, y: 64, z: -5 });

  // 1b. A longer reflex reserves exactly one job without launching a Runner.
  assert.notEqual(core.handoverSince, null);
  const longStarted = Promise.withResolvers();
  const longGate = Promise.withResolvers();
  body.execute = (id) => {
    if (id === 'mc.move') {
      longStarted.resolve();
      return longGate.promise;
    }
    return { status: 'ok', effects: 'confirmed' };
  };
  const longReflex = core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 14, y: 64, z: -5 }, route: 'safe' },
    hazard: 'lava',
    safeOnly: true,
  });
  await longStarted.promise;
  core.handoverSince = performance.now() - 100;
  const args={ code:'return 2;',request_id:'w2b-reservation' };
  const reservation = await core.call('run_script',args);
  assert.equal(reservation.state,'running');
  assert.equal(reservation.phase,'waiting_for_body');
  assert.match(reservation.runtime_state, /<runtime_state/);
  assert.equal((await core.call('status',{job_id:reservation.job_id})).phase,'waiting_for_body');
  assert.equal(core.handoverSince, null);
  assert.equal(runnerStarts, 1);
  const same=await core.call('run_script',args);
  assert.equal(same.job_id,reservation.job_id);
  assert.equal(same.phase,'waiting_for_body');
  await assert.rejects(core.call('run_script',{...args,code:'return 3;'}),{code:E.REQUEST_CONFLICT});
  const unrelatedQueued=await core.call('run_script',{...args,request_id:'unrelated'});
  assert.equal(unrelatedQueued.state,'queued');
  assert.equal(unrelatedQueued.queue_pos,1);
  await core.call('stop',{job_id:unrelatedQueued.job_id});

  longGate.resolve({ status: 'ok', effects: 'confirmed' });
  await longReflex;
  const finished=await core.jobs.get(reservation.job_id).done;
  assert.equal(finished.state,'ok');
  assert.equal((await core.call('run_script',args)).final_event_seq,finished.final_event_seq);
  assert.equal(runnerStarts, 2);

  // 1c. Owner stop() during reflexAdmissionWaitMs aborts immediately with INTERRUPTED without waiting full timeout.
  core.reflexAdmissionWaitMs = 500;
  const stopWaitStarted = Promise.withResolvers();
  const stopWaitGate = Promise.withResolvers();
  body.execute = (id, _args, ctx) => {
    if (id === 'mc.move') {
      stopWaitStarted.resolve();
      return new Promise((resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new ContractError(E.INTERRUPTED, 'stopped')), { once: true });
        stopWaitGate.promise.then(resolve);
      });
    }
    return { status: 'ok', effects: 'confirmed' };
  };
  const heldReflex = core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now() + 1,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 15, y: 64, z: -5 }, route: 'safe' },
    hazard: 'lava',
    safeOnly: true,
  }).catch(() => {});
  await stopWaitStarted.promise;
  const tAbort0 = Date.now();
  const waitCall = core.call('run_script', { code: 'return 3;', request_id: 'w2b-abort-wait' });
  await new Promise((r) => setImmediate(r));
  await core.call('stop');
  await assert.rejects(waitCall, { code: E.INTERRUPTED });
  assert.ok(Date.now() - tAbort0 < 250, 'stop() must abort reflex admission wait immediately');
  stopWaitGate.resolve({ status: 'ok', effects: 'confirmed' });
  await heldReflex;
  core.reflexAdmissionWaitMs = 50;

  // 2. Known rejection (confirmed: false, effects: 'confirmed', no unconfirmed) is NOT classified as unconfirmed.
  const rejExecBody = new FakeBodyAdapter();
  const capMetrics = [];
  const rejCore = new DaemonCore({ body: rejExecBody });
  const origRecordCap = rejCore.metrics.recordCapability.bind(rejCore.metrics);
  rejCore.metrics.recordCapability = (entry) => {
    capMetrics.push(entry);
    return origRecordCap(entry);
  };
  t.after(() => rejCore.close());
  await rejCore.call('connect', { profile: 'local' });
  rejExecBody.execute = async (id) => {
    if (id === 'mc.dig') {
      return { status: 'blocked', confirmed: false, effects: 'confirmed', reason: 'protected_region', dispatch: 'sent' };
    }
    return { status: 'ok', confirmed: true, effects: 'confirmed' };
  };
  const rejRes = await rejCore.call('run_script', {
    request_id: 'w2b-known-reject',
    code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return true;',
  });
  assert.equal(rejRes.state, 'ok');
  const digCap = capMetrics.find((c) => c.id === 'mc.dig');
  assert.equal(digCap.confirmed, false);
  assert.equal(digCap.outcome.knownRejected, true);
  assert.equal(digCap.outcome.unconfirmed, false);
  assert.equal(rejCore.metricsSnapshot().smoothness.capability_outcomes['mc.dig'].unconfirmed, 0);

  // 3. Tier-1 natural Chinese progress/mineral queries vs imperative directives & enderman neutrality.
  await core.call('run_script',{ code:'return null;',request_id:'w2b-explicit-resume' });
  const ownerQuery = text => { chatClock += LIMITS.SAY_MIN_INTERVAL_MS; body.playerChat('Alex', text); };
  body.pos = { x: 10, y: 64, z: -5 };
  const origSnap = body.snapshot.bind(body);
  body.snapshot = () => ({
    ...origSnap(),
    nearby: [{ id: 88, name: 'enderman', type: 'hostile', pos: { x: 13, y: 64, z: -5 } }],
  });
  ownerQuery('还有多少血');
  const endermanEv = core.events.rows.at(-1).event;
  assert.equal(endermanEv.local_acked, true);
  assert.doesNotMatch(endermanEv.local_ack_text, /敌怪/);

  // Adding an actual hostile mob (zombie) reports 1 hostile.
  body.snapshot = () => ({
    ...origSnap(),
    nearby: [
      { id: 88, name: 'enderman', type: 'hostile', pos: { x: 13, y: 64, z: -5 } },
      { id: 89, name: 'zombie', type: 'mob', pos: { x: 14, y: 64, z: -5 } },
    ],
  });
  ownerQuery('还有多少血');
  assert.match(core.events.rows.at(-1).event.local_ack_text, /附近有 1 只敌怪/);
  body.snapshot = origSnap;

  for (const q of ['你挖到铁了吗', '找到铁矿了吗']) {
    ownerQuery(q);
    const ev = core.events.rows.at(-1).event;
    assert.equal(ev.local_acked, true, `expected Tier-1 reply for "${q}"`);
    assert.match(ev.local_ack_text, /粗铁 3/);
  }
  ownerQuery('挖到矿了吗');
  const oreEv = core.events.rows.at(-1).event;
  assert.equal(oreEv.local_acked, true);
  assert.match(oreEv.local_ack_text, /粗铁 3|煤炭 2/);
  assert.doesNotMatch(oreEv.local_ack_text, /圆石/);

  for (const cmd of ['去帮我挖点铁', '帮我挖点铁', '把铁拿回来']) {
    const before = body.chatLines.length;
    ownerQuery(cmd);
    const ev = core.events.rows.at(-1).event;
    assert.equal(ev.local_acked, false, `imperative "${cmd}" must route to external brain (not Tier-1)`);
    assert.equal(body.chatLines.length, before);
  }
  // Cancellable Tier-2 grace ack cancels cleanly on say({ reply_to }) even without recent polls.
  const lastImpSeq = core.events.rows.at(-1).event.seq;
  const linesBeforeSayCancel = body.chatLines.length;
  await core.call('say', { text: '好，我去拿铁。', request_id: 'w2b-cancel-t2', reply_to: lastImpSeq });
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(body.chatLines.length, linesBeforeSayCancel + 1);
  assert.equal(body.chatLines.at(-1), '好，我去拿铁。');

  // 4. Inline code skips includePlaybooks when "lib" is absent, enables when present.
  assert.equal(startOpts[0]?.includePlaybooks, false);
  await core.call('run_script', {
    code: 'return typeof lib;',
    request_id: 'w2b-with-lib-flag',
    processed_after: core.events.seq,
  });
  assert.equal(startOpts.at(-1)?.includePlaybooks, true);
});

test('bounded reflex transition reservation, stop/disconnect/transport wakeup and concurrent request idempotency', async (t) => {
  // Helper: guard against unbounded hangs so pre-fix failures fail fast instead of timing out the suite.
  const raceWithin = (promise, ms, label) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for: ${label}`)), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  };

  // 1. The default fast settle is 250ms; a still-held transition returns a waiting job.
  {
    const body = new FakeBodyAdapter();
    let runnerStarts = 0;
    const runner = {
      start: () => {
        runnerStarts++;
        return { done: Promise.resolve({ state: 'ok', effects: 'confirmed', returned: 1 }), stop() {} };
      },
    };
    const core = new DaemonCore({ body, runner, cleanupMs: 4000 });
    assert.equal(core.reflexAdmissionWaitMs, 250);

    let activeGates = [];
    const releaseAllGates = () => {
      for (const g of activeGates) g.resolve(true);
      activeGates = [];
    };
    t.after(async () => {
      releaseAllGates();
      await core.close();
    });
    await core.call('connect', { profile: 'local' });

    const idleStarted = Promise.withResolvers();
    const stopGate = Promise.withResolvers();
    const stopEntered = Promise.withResolvers();
    activeGates.push(stopGate);
    body.hasActiveHazard = (h) => h === 'lava';
    body.stopControls = () => {
      stopEntered.resolve();
      return stopGate.promise;
    };
    body.execute = (id, _args, ctx) => {
      if (id === 'mc.look') {
        idleStarted.resolve();
        return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
      }
      return { status: 'ok', effects: 'confirmed' };
    };

    const idle = core.runReflex({
      kind: 'autonomy_proposal',
      epoch: core.epoch,
      stopGeneration: core.stopLatch.stopGeneration,
      sampleAt: Date.now(),
      tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
      id: 'mc.look',
      args: { entityId: 7 },
      silent: true,
    }).catch(() => {});
    await idleStarted.promise;

    const transitionTask = core.runReflex({
      kind: 'autonomy_proposal',
      epoch: core.epoch,
      stopGeneration: core.stopLatch.stopGeneration,
      sampleAt: Date.now() + 1,
      tier: AUTONOMY_TIERS.VITAL_ESCAPE,
      id: 'mc.move',
      args: { to: { x: 4, y: 64, z: 0 }, route: 'safe' },
      hazard: 'lava',
      safeOnly: true,
    });
    await stopEntered.promise;
    assert.ok(core._reflexTransition);

    const t0 = Date.now();
    const reservation = await raceWithin(
      core.call('run_script', { code: 'return 1;', request_id: 'f3-fast-settle' }),
      600,
      'waiting_for_body during a held reflex transition'
    );
    const elapsed = Date.now() - t0;
    assert.equal(reservation.state,'running');
    assert.equal(reservation.phase,'waiting_for_body');
    const job=core.jobs.get(reservation.job_id);
    assert.equal(runnerStarts, 0);
    assert.ok(elapsed >= 200, `expected ~250ms fast settle, got ${elapsed}ms`);

    releaseAllGates();
    await Promise.all([idle, transitionTask]);
    assert.equal((await job.done).state,'ok');
  }

  // 2. Immediate wakeup on stop(), owner_halt in chat, disconnect(), and signal.abort during active _reflexTransition.
  for (const mode of ['stop', 'owner_halt', 'disconnect', 'signal_abort']) {
    const body = new FakeBodyAdapter();
    const core = new DaemonCore({
      body,
      owners: new OwnerRegistry({ owners: ['Alex'] }),
      reflexAdmissionWaitMs: 2000,
      cleanupMs: 4000,
    });
    const stopGate = Promise.withResolvers();
    t.after(async () => {
      stopGate.resolve(true);
      await core.close();
    });
    await core.call('connect', { profile: 'local' });

    const idleStarted = Promise.withResolvers();
    const stopEntered = Promise.withResolvers();
    body.hasActiveHazard = (h) => h === 'lava';
    body.stopControls = () => {
      stopEntered.resolve();
      return stopGate.promise;
    };
    body.execute = (id, _args, ctx) => {
      if (id === 'mc.look') {
        idleStarted.resolve();
        return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
      }
      return { status: 'ok', effects: 'confirmed' };
    };

    const idle = core.runReflex({
      kind: 'autonomy_proposal',
      epoch: core.epoch,
      stopGeneration: core.stopLatch.stopGeneration,
      sampleAt: Date.now(),
      tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
      id: 'mc.look',
      args: { entityId: 9 },
      silent: true,
    }).catch(() => {});
    await idleStarted.promise;

    const transitionTask = core.runReflex({
      kind: 'autonomy_proposal',
      epoch: core.epoch,
      stopGeneration: core.stopLatch.stopGeneration,
      sampleAt: Date.now() + 1,
      tier: AUTONOMY_TIERS.VITAL_ESCAPE,
      id: 'mc.move',
      args: { to: { x: 5, y: 64, z: 0 }, route: 'safe' },
      hazard: 'lava',
      safeOnly: true,
    }).catch(() => {});
    await stopEntered.promise;
    assert.ok(core._reflexTransition);

    const ac = new AbortController();
    const t0 = Date.now();
    const waitCall = core.call('run_script', { code: 'return 1;', request_id: `f3-wake-${mode}` }, { signal: ac.signal });
    const waitExpect = assert.rejects(waitCall, { code: E.INTERRUPTED });
    await new Promise((r) => setImmediate(r));

    let triggerTask = Promise.resolve();
    if (mode === 'stop') {
      triggerTask = core.call('stop');
    } else if (mode === 'owner_halt') {
      body.playerChat('Alex', '停下');
    } else if (mode === 'disconnect') {
      triggerTask = core.disconnect();
    } else {
      ac.abort();
    }

    await raceWithin(
      waitExpect,
      400,
      `immediate wakeup on ${mode}`
    );
    assert.ok(Date.now() - t0 < 350, `expected immediate wakeup for ${mode}`);
    stopGate.resolve(true);
    await Promise.all([triggerTask, idle, transitionTask]);
  }

  // 3. Three concurrent callers with same request_id waiting on _reflexTransition and on _activeReflex:
  //    two matching callers share the same job_id (no BODY_BUSY), third mismatched caller gets REQUEST_CONFLICT.
  for (const waitPhase of ['transition', 'active_reflex']) {
    const body = new FakeBodyAdapter();
    let runnerStarts = 0;
    let scriptGate = Promise.withResolvers();
    const runner = {
      start: () => {
        runnerStarts++;
        return {
          done: scriptGate.promise,
          stop() { scriptGate.resolve({ state: 'stopped', effects: 'confirmed' }); },
        };
      },
    };
    const core = new DaemonCore({ body, runner, reflexAdmissionWaitMs: 600, syncWaitMs: 500, cleanupMs: 2000 });
    const releaseGate = Promise.withResolvers();
    t.after(async () => {
      releaseGate.resolve(true);
      scriptGate.resolve({ state: 'ok', effects: 'confirmed' });
      await core.close();
    });
    await core.call('connect', { profile: 'local' });

    const idleStarted = Promise.withResolvers();
    const transitionEntered = Promise.withResolvers();
    const activeEntered = Promise.withResolvers();
    body.hasActiveHazard = (h) => h === 'lava';
    if (waitPhase === 'transition') {
      body.stopControls = () => {
        transitionEntered.resolve();
        return releaseGate.promise;
      };
    }
    body.execute = (id, _args, ctx) => {
      if (id === 'mc.look') {
        idleStarted.resolve();
        return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
      }
      if (id === 'mc.move' && waitPhase === 'active_reflex') {
        activeEntered.resolve();
        return releaseGate.promise.then(() => ({ status: 'ok', effects: 'confirmed' }));
      }
      return { status: 'ok', effects: 'confirmed' };
    };

    let idleTask = Promise.resolve();
    if (waitPhase === 'transition') {
      idleTask = core.runReflex({
        kind: 'autonomy_proposal',
        epoch: core.epoch,
        stopGeneration: core.stopLatch.stopGeneration,
        sampleAt: Date.now(),
        tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
        id: 'mc.look',
        args: { entityId: 11 },
        silent: true,
      }).catch(() => {});
      await idleStarted.promise;
    }

    const reflexTask = core.runReflex({
      kind: 'autonomy_proposal',
      epoch: core.epoch,
      stopGeneration: core.stopLatch.stopGeneration,
      sampleAt: Date.now() + 1,
      tier: AUTONOMY_TIERS.VITAL_ESCAPE,
      id: 'mc.move',
      args: { to: { x: 6, y: 64, z: 0 }, route: 'safe' },
      hazard: 'lava',
      safeOnly: true,
    });

    if (waitPhase === 'transition') {
      await transitionEntered.promise;
      assert.ok(core._reflexTransition);
    } else {
      await activeEntered.promise;
      assert.ok(core._activeReflex);
    }

    const reqId = `f3-concurrent-${waitPhase}`;
    const c1 = core.call('run_script', { code: 'return 1;', request_id: reqId });
    const c2 = core.call('run_script', { code: 'return 1;', request_id: reqId });
    const c3 = core.call('run_script', { code: 'return 2;', request_id: reqId });
    await new Promise((r) => setImmediate(r));

    releaseGate.resolve(true);
    setTimeout(() => scriptGate.resolve({ state: 'ok', effects: 'confirmed', returned: 'done' }), 15);

    const [r1, r2, r3] = await raceWithin(
      Promise.allSettled([c1, c2, c3]),
      1000,
      `3 concurrent callers during ${waitPhase}`
    );
    await Promise.all([idleTask, reflexTask]);

    assert.equal(r1.status, 'fulfilled', r1.status === 'rejected' ? r1.reason?.message : '');
    assert.equal(r2.status, 'fulfilled', r2.status === 'rejected' ? r2.reason?.message : '');
    assert.equal(r1.value.state, 'ok');
    assert.equal(r2.value.state, 'ok');
    assert.equal(r2.value.job_id, r1.value.job_id);
    assert.equal(runnerStarts, 1);
    assert.equal(r3.status, 'rejected');
    assert.equal(r3.reason?.code, E.REQUEST_CONFLICT);
  }
});

test('R3F-C: unified bounded/cancellable idle-lease preemption and pre-start pending query recheck', async (t) => {
  const raceWithin = (promise, ms, label) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for: ${label}`)), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  };

  // 1. Slow idle-lease cleanup returns a reservation and grants it when controls settle.
  {
    const body = new FakeBodyAdapter();
    let runnerStarts = 0;
    const runner = {
      start: () => {
        runnerStarts++;
        return { done: Promise.resolve({ state: 'ok', effects: 'confirmed', returned: 1 }), stop() {} };
      },
    };
    const core = new DaemonCore({ body, runner, reflexAdmissionWaitMs: 40, cleanupMs: 2000 });
    const stopGate = Promise.withResolvers();
    const stopEntered = Promise.withResolvers();
    t.after(async () => {
      stopGate.resolve(true);
      await core.close();
    });
    await core.call('connect', { profile: 'local' });

    const idleStarted = Promise.withResolvers();
    body.stopControls = () => {
      stopEntered.resolve();
      return stopGate.promise;
    };
    body.execute = (id, _args, ctx) => {
      if (id === 'mc.look') {
        idleStarted.resolve();
        return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
      }
      return { status: 'ok', effects: 'confirmed' };
    };
    const idleTask = core.runReflex({
      kind: 'autonomy_proposal',
      epoch: core.epoch,
      stopGeneration: core.stopLatch.stopGeneration,
      sampleAt: Date.now(),
      tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
      id: 'mc.look',
      args: { entityId: 12 },
      silent: true,
    }).catch(() => {});
    await idleStarted.promise;

    const reservation = await raceWithin(
      core.call('run_script', { code: 'return 1;', request_id: 'r3fc-idle-bounded' }),
      250,
      'waiting_for_body during slow idle-lease revoke'
    );
    await stopEntered.promise;
    assert.equal(reservation.state,'running');
    assert.equal(reservation.phase,'waiting_for_body');
    const job=core.jobs.get(reservation.job_id);
    assert.equal(runnerStarts, 0);

    stopGate.resolve(true);
    await idleTask;
    assert.equal((await job.done).state,'ok');
    assert.equal(runnerStarts, 1);
  }

  // 2. signal.abort and disconnect wake immediately during idle-lease preemption.
  for (const mode of ['signal_abort', 'disconnect', 'owner_halt']) {
    const body = new FakeBodyAdapter();
    let runnerStarts = 0;
    const core = new DaemonCore({
      body,
      owners: new OwnerRegistry({ owners: ['Alex'] }),
      runner: {
        start: () => {
          runnerStarts++;
          return { done: Promise.resolve({ state: 'ok', effects: 'confirmed' }), stop() {} };
        },
      },
      reflexAdmissionWaitMs: 2000,
      cleanupMs: 4000,
    });
    const stopGate = Promise.withResolvers();
    const stopEntered = Promise.withResolvers();
    t.after(async () => {
      stopGate.resolve(true);
      await core.close();
    });
    await core.call('connect', { profile: 'local' });

    const idleStarted = Promise.withResolvers();
    body.stopControls = () => {
      stopEntered.resolve();
      return stopGate.promise;
    };
    body.execute = (id, _args, ctx) => {
      if (id === 'mc.look') {
        idleStarted.resolve();
        return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
      }
      return { status: 'ok', effects: 'confirmed' };
    };
    const idleTask = core.runReflex({
      kind: 'autonomy_proposal',
      epoch: core.epoch,
      stopGeneration: core.stopLatch.stopGeneration,
      sampleAt: Date.now(),
      tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
      id: 'mc.look',
      args: { entityId: 13 },
      silent: true,
    }).catch(() => {});
    await idleStarted.promise;

    const ac = new AbortController();
    const t0 = Date.now();
    const call = core.call('run_script', { code: 'return 1;', request_id: `r3fc-wake-${mode}` }, { signal: ac.signal });
    const expectErr = assert.rejects(call, { code: E.INTERRUPTED });
    await stopEntered.promise;

    let triggerTask = Promise.resolve();
    if (mode === 'signal_abort') ac.abort();
    else if (mode === 'disconnect') triggerTask = core.disconnect();
    else body.playerChat('Alex', '停下');

    await raceWithin(expectErr, 300, `immediate wakeup on ${mode} during idle preemption`);
    assert.ok(Date.now() - t0 < 250);
    assert.equal(core.requests.has(`r3fc-wake-${mode}`), false);
    assert.equal(runnerStarts, 0);

    stopGate.resolve(true);
    await Promise.all([triggerTask, idleTask]);
  }

  // 3. Owner query arriving during idle-lease preemption defers cleanly before startJob (never starts script).
  {
    const body = new FakeBodyAdapter();
    let runnerStarts = 0;
    const core = new DaemonCore({
      body,
      owners: new OwnerRegistry({ owners: ['Alex'] }),
      runner: {
        start: () => {
          runnerStarts++;
          return { done: Promise.resolve({ state: 'ok', effects: 'confirmed', returned: 7 }), stop() {} };
        },
      },
      reflexAdmissionWaitMs: 1000,
      cleanupMs: 2000,
    });
    const stopGate = Promise.withResolvers();
    const stopEntered = Promise.withResolvers();
    t.after(async () => {
      stopGate.resolve(true);
      await core.close();
    });
    await core.call('connect', { profile: 'local' });

    const idleStarted = Promise.withResolvers();
    body.stopControls = () => {
      stopEntered.resolve();
      return stopGate.promise;
    };
    body.execute = (id, _args, ctx) => {
      if (id === 'mc.look') {
        idleStarted.resolve();
        return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
      }
      return { status: 'ok', effects: 'confirmed' };
    };
    const idleTask = core.runReflex({
      kind: 'autonomy_proposal',
      epoch: core.epoch,
      stopGeneration: core.stopLatch.stopGeneration,
      sampleAt: Date.now(),
      tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
      id: 'mc.look',
      args: { entityId: 14 },
      silent: true,
    }).catch(() => {});
    await idleStarted.promise;

    const call = core.call('run_script', { code: 'return 7;', request_id: 'r3fc-idle-query' });
    await stopEntered.promise;
    body.playerChat('Alex', '去帮我挖点铁矿');
    const querySeq = core.events.seq;
    stopGate.resolve(true);

    const reply = await raceWithin(call, 500, 'owner_query_pending after idle preemption');
    await idleTask;
    assert.equal(reply.state, 'deferred');
    assert.equal(reply.reason, 'owner_query_pending');
    assert.equal(reply.owner_query_pending, querySeq);
    assert.equal(runnerStarts, 0);
    assert.equal(core.active ?? null, null);
    assert.equal(core.requests.has('r3fc-idle-query'), false);

    const started = await core.call('run_script', {
      code: 'return 7;',
      request_id: 'r3fc-idle-query',
      processed_after: querySeq,
    });
    assert.equal(started.state, 'ok');
    assert.equal(started.returned, 7);
    assert.equal(runnerStarts, 1);
  }

  // 4. Concurrent callers with same request_id share job_id across idle-lease preemption while mismatched caller gets REQUEST_CONFLICT.
  {
    const body = new FakeBodyAdapter();
    let runnerStarts = 0;
    const scriptGate = Promise.withResolvers();
    const core = new DaemonCore({
      body,
      runner: {
        start: () => {
          runnerStarts++;
          return {
            done: scriptGate.promise,
            stop() { scriptGate.resolve({ state: 'stopped', effects: 'confirmed' }); },
          };
        },
      },
      reflexAdmissionWaitMs: 600,
      syncWaitMs: 500,
      cleanupMs: 2000,
    });
    const stopGate = Promise.withResolvers();
    const stopEntered = Promise.withResolvers();
    t.after(async () => {
      stopGate.resolve(true);
      scriptGate.resolve({ state: 'ok', effects: 'confirmed' });
      await core.close();
    });
    await core.call('connect', { profile: 'local' });

    const idleStarted = Promise.withResolvers();
    body.stopControls = () => {
      stopEntered.resolve();
      return stopGate.promise;
    };
    body.execute = (id, _args, ctx) => {
      if (id === 'mc.look') {
        idleStarted.resolve();
        return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('preempted')), { once: true }));
      }
      return { status: 'ok', effects: 'confirmed' };
    };
    const idleTask = core.runReflex({
      kind: 'autonomy_proposal',
      epoch: core.epoch,
      stopGeneration: core.stopLatch.stopGeneration,
      sampleAt: Date.now(),
      tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
      id: 'mc.look',
      args: { entityId: 15 },
      silent: true,
    }).catch(() => {});
    await idleStarted.promise;

    const reqId = 'r3fc-idle-concurrent';
    const c1 = core.call('run_script', { code: 'return 1;', request_id: reqId });
    await stopEntered.promise;
    const c2 = core.call('run_script', { code: 'return 1;', request_id: reqId });
    const c3 = core.call('run_script', { code: 'return 2;', request_id: reqId });
    await new Promise((r) => setImmediate(r));

    stopGate.resolve(true);
    setTimeout(() => scriptGate.resolve({ state: 'ok', effects: 'confirmed', returned: 'ok' }), 15);
    const [r1, r2, r3] = await raceWithin(
      Promise.allSettled([c1, c2, c3]),
      1000,
      '3 concurrent callers during idle preemption'
    );
    await idleTask;
    assert.equal(r1.status, 'fulfilled');
    assert.equal(r2.status, 'fulfilled');
    assert.equal(r1.value.state, 'ok');
    assert.equal(r2.value.job_id, r1.value.job_id);
    assert.equal(runnerStarts, 1);
    assert.equal(r3.status, 'rejected');
    assert.equal(r3.reason?.code, E.REQUEST_CONFLICT);
  }
});

test('Wave2-M: ActionArbiter tags revokeReason and normalizes mid-bite mc.use aborted to paused_by_reflex while preserving unknown effects', async (t) => {
  const body = new FakeBodyAdapter();
  const core = new DaemonCore({ body });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // 1. Mid-bite mc.use aborted by reflex suspend() normalizes reason:'aborted' -> 'paused_by_reflex' while keeping effects:'unknown'.
  const leaseEat = core.arbiter.acquire('eat-pause', core.epoch, AUTONOMY_TIERS.COGNITIVE_TASK);
  const eatStarted = Promise.withResolvers();
  const eatExec = core.arbiter.execute(leaseEat, true, (ctx) => {
    eatStarted.resolve();
    return new Promise((resolve) => {
      ctx.signal.addEventListener('abort', () => {
        resolve({
          status: 'unconfirmed',
          dispatch: 'sent',
          effects: 'unknown',
          confirmed: false,
          reason: 'aborted',
        });
      }, { once: true });
    });
  });
  await eatStarted.promise;
  await core.arbiter.suspend(leaseEat);
  assert.equal(leaseEat.revokeReason, 'preempted');
  assert.equal(core.arbiter.resume(leaseEat), true);
  assert.equal(leaseEat.revokeReason, null);
  const eatRes = await eatExec;
  assert.equal(eatRes.status, 'unconfirmed');
  assert.equal(eatRes.dispatch, 'sent');
  assert.equal(eatRes.effects, 'unknown');
  assert.equal(eatRes.reason, 'paused_by_reflex');
  core.arbiter.release(leaseEat);

  // 2. Pre-send aborted during suspend() also normalizes reason:'aborted' -> 'paused_by_reflex' with effects:'confirmed'.
  const leasePre = core.arbiter.acquire('eat-presend', core.epoch, AUTONOMY_TIERS.COGNITIVE_TASK);
  const preStarted = Promise.withResolvers();
  const preExec = core.arbiter.execute(leasePre, true, (ctx) => {
    preStarted.resolve();
    return new Promise((resolve) => {
      ctx.signal.addEventListener('abort', () => {
        resolve({ status: 'blocked', dispatch: 'notSent', effects: 'confirmed', confirmed: false, reason: 'aborted' });
      }, { once: true });
    });
  });
  await preStarted.promise;
  await core.arbiter.suspend(leasePre);
  assert.equal(core.arbiter.resume(leasePre), true);
  const preRes = await preExec;
  assert.equal(preRes.reason, 'paused_by_reflex');
  assert.equal(preRes.effects, 'confirmed');
  core.arbiter.release(leasePre);

  // 3. Owner stop / stale revoke NEVER turns aborted into paused_by_reflex, and tags structured revokeReason.
  const leaseStop = core.arbiter.acquire('stop-abort', core.epoch, AUTONOMY_TIERS.COGNITIVE_TASK);
  const stopStarted = Promise.withResolvers();
  const stopExec = core.arbiter.execute(leaseStop, true, (ctx) => {
    stopStarted.resolve();
    return new Promise((resolve) => {
      ctx.signal.addEventListener('abort', () => {
        resolve({ status: 'blocked', dispatch: 'notSent', effects: 'confirmed', reason: 'aborted' });
      }, { once: true });
    });
  });
  await stopStarted.promise;
  await core.arbiter.revoke(leaseStop);
  assert.equal(leaseStop.revokeReason, 'stopped');
  const stopRes = await stopExec;
  assert.equal(stopRes.reason, 'aborted');

  const leaseStale = core.arbiter.acquire('stale-abort', core.epoch, AUTONOMY_TIERS.COGNITIVE_TASK);
  body.setEpoch(core.epoch + 1);
  await core.arbiter.revoke(leaseStale);
  assert.equal(leaseStale.revokeReason, 'stale');
});

test('Wave2-M: DaemonCore runReflex preemption passes preempted:true, avoids 4-20s backoffs, preserves raw INTERRUPTED denominator, and plumbs readiness events', async (t) => {
  const body = new FakeBodyAdapter({ position: { x: 20, y: 64, z: 0 } });
  const recordedOutcomes = [];
  const core = new DaemonCore({ body, syncWaitMs: 2000 });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const origRecord = core.reflex.recordReflexOutcome.bind(core.reflex);
  core.reflex.recordReflexOutcome = (entry) => {
    recordedOutcomes.push(entry);
    return origRecord(entry);
  };
  core.reflex.stack.setAnchor('base', { pos: { x: 0, y: 64, z: 0 }, radius: 8, dimension: 'overworld', worldProfile: 'local' });

  // 1. THREAT_RESPONSE retreat preempted by VITAL_ESCAPE must NOT trigger 4s retreatBlock backoff, while recording INTERRUPTED + preempted.
  body.hasActiveHazard = (h) => h === 'lava';
  const retreatStarted = Promise.withResolvers();
  body.execute = async (id, args, ctx) => {
    if (id === 'mc.move' && args?.awayFrom) {
      retreatStarted.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => {
        reject(new ContractError(E.INTERRUPTED, 'preempted by vital escape'));
      }, { once: true }));
    }
    return { status: 'ok', reached: true, effects: 'confirmed' };
  };
  const retreatRun = core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now(),
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    id: 'mc.move',
    ruleId: 'threat_assessment_retreat',
    args: { awayFrom: { x: 22, y: 64, z: 0 }, distance: 8, route: 'safe' },
  }).catch((e) => e);
  await retreatStarted.promise;
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now() + 1,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 18, y: 64, z: 0 }, route: 'safe' },
    hazard: 'lava',
    safeOnly: true,
  });
  await retreatRun;

  assert.equal(core.reflex.stack.retreatBlock, null, 'preempted retreat must NOT set 4s retreatBlock');
  assert.ok(recordedOutcomes.some((o) => o.preempted === true && o.tier === AUTONOMY_TIERS.THREAT_RESPONSE));

  // 2. IDLE_AUTONOMY pickup preempted by new foreground run_script must NOT set 20s drop backoff.
  const pickupStarted = Promise.withResolvers();
  body.execute = async (id, args, ctx) => {
    if (id === 'mc.move' && args?.entityId === 77) {
      pickupStarted.resolve();
      return new Promise((_, reject) => ctx.signal.addEventListener('abort', () => {
        reject(new ContractError(E.INTERRUPTED, 'preempted by foreground script'));
      }, { once: true }));
    }
    return { status: 'ok', effects: 'confirmed' };
  };
  const pickupRun = core.runReflex({
    kind: 'autonomy_proposal',
    epoch: core.epoch,
    stopGeneration: core.stopLatch.stopGeneration,
    sampleAt: Date.now() + 2,
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    ruleId: 'idle_pickup',
    targetId: 77,
    id: 'mc.move',
    args: { entityId: 77, route: 'safe' },
  }).catch((e) => e);
  await pickupStarted.promise;
  const fgRes = await core.call('run_script', { code: 'return 42;', request_id: 'preempt-pickup-fg' });
  assert.equal(fgRes.state, 'ok');
  assert.equal(fgRes.returned, 42);
  await pickupRun;

  assert.equal(
    core.reflex.stack.isDropBackedOff({ dropId: 77, epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration }),
    false,
    'preempted idle_pickup must NOT set 20s drop backoff'
  );
  const reflexMetrics = core.metricsSnapshot().smoothness.reflex;
  assert.equal(reflexMetrics.failures.INTERRUPTED, 2);
  assert.equal(reflexMetrics.failed, 2);
  assert.equal(reflexMetrics.preempted, 2);
  assert.equal(reflexMetrics.preempted_failures, 2);
  assert.equal(reflexMetrics.physical_failures, 0);

  // 3. Internal readiness plumbing (ready/recovering <-> ready/available) keeps MCP phase='ready' and preserves StopLatch owner-stop semantics.
  assert.equal(core.readinessState(), 'ready/available');
  core.stopLatch.stop(Date.now(), { origin: 'owner_chat', querySeq: 9 });
  body.emit('readiness', { epoch: core.epoch, state: 'ready/recovering', reason: 'post_hit_settle' });
  assert.equal(core.state, 'ready', 'external MCP state must stay ready');
  assert.equal(core.readinessState(), 'ready/recovering');
  assert.equal(core.stopLatch.halted, true);
  assert.equal(core.stopLatch.haltOrigin, 'owner_chat');
  assert.equal(core.stopLatch.haltQuerySeq, 9);

  body.emit('readiness', { epoch: core.epoch, state: 'ready/available' });
  assert.equal(core.state, 'ready');
  assert.equal(core.readinessState(), 'ready/available');
  assert.equal(core.stopLatch.halted, true);
  assert.equal(core.stopLatch.haltOrigin, 'owner_chat');
});

test('non-directive feedback and Tier-1 cooldown or send failure keep active work running',async t=>{
  let now=Date.now();
  const body=new FakeBodyAdapter(), entered=Promise.withResolvers(), finish=Promise.withResolvers();
  const core=new DaemonCore({ body,owners:new OwnerRegistry({ owners:['Alex'] }),
    commandPolicy:new CommandPolicy({ clock:()=>now }),ownerAckCooldownMs:5_000,ambientChat:false });
  t.after(async()=>{ finish.resolve(); await core.close(); });
  core.ownerChat.clock=()=>now;
  await core.call('connect',{ profile:'local' });
  const execute=body.execute.bind(body);
  body.execute=async(cap,args,ctx)=>{
    if (cap==='mc.wait') {
      entered.resolve(ctx);
      await finish.promise;
      ctx.guard();
      return {};
    }
    return execute(cap,args,ctx);
  };
  const yieldSpy=t.mock.method(core,'_requestOwnerSoftYield');
  const call=core.call('run_script',{ request_id:'persist',code:'await mc.wait({durationMs:80}); return 42;' });
  let returned=false;
  call.then(()=>{ returned=true; });
  const ctx=await entered.promise, job=core.active;
  const after=core.events.seq, stopGen=core.stopLatch.stopGeneration;
  const feedback=['快点啊','怎么又在绕圈圈','什么情况','怎么老是卡这个预算'];
  for (const line of feedback) body.playerChat('Alex',line);
  body.playerChat('Guest','停手');
  body.playerChat('Guest','改去挖钻石');
  body.playerChat('Alex','你在哪？');
  body.playerChat('Alex','血量多少？'); // Tier-1 cooldown.
  now+=5_000;
  body.chat=()=>Promise.reject(new Error('wire send failed'));
  body.playerChat('Alex','在吗'); // Tier-1 send failure.
  await new Promise(resolve=>setImmediate(resolve));

  const page=await core.call('get_events',{ after,wait_s:0 });
  assert.deepEqual(page.events.filter(e=>e.type==='query').map(e=>e.text),[...feedback,'你在哪？','血量多少？','在吗']);
  assert.deepEqual(page.events.filter(e=>e.type==='chat').map(e=>e.text),['停手','改去挖钻石']);
  assert.equal(page.events.find(e=>e.text==='你在哪？').local_answered,true);
  for (const line of ['血量多少？','在吗']) assert.equal(page.events.find(e=>e.text===line).local_answered,false);
  assert.equal(yieldSpy.mock.callCount(),0);
  assert.equal(returned,false,'passive questions must not end the synchronous wait');
  assert.equal(core.active,job);
  assert.equal(ctx.signal.aborted,false);
  assert.equal(core.stopLatch.halted,false);
  assert.equal(core.stopLatch.stopGeneration,stopGen);
  assert.equal(core.metricsSnapshot().smoothness.companion_chat.non_directive_no_interruptions,7);
  finish.resolve();
  const receipt=await call;
  assert.equal(receipt.job_id,job.id);
  assert.equal(receipt.returned,42);
  assert.equal(receipt.owner_query_pending,undefined);
  body.emit('readiness',{ epoch:core.epoch,state:'ready/recovering',reason:'post_hit_settle' });
  const next=await core.call('run_script',{ request_id:'another-order',code:'return 99;' });
  assert.equal(next.state,'ok');
  assert.equal(next.phase,undefined);
  assert.equal(next.owner_query_pending,undefined);
  assert.equal(next.returned,99);
});

test('owner directives drain confirmed and unknown writes without latching stop', async () => {
  const { ScriptRunner } = await import('../../dist/runner/index.js');

  // An in-flight atomic 763 write drains to its receipt; the next write does not dispatch.
  {
    const body = new FakeBodyAdapter();
    const core = new DaemonCore({
      body,
      runner: new ScriptRunner({ overrideDir: null }),
      owners: new OwnerRegistry({ owners: ['ZSHqwert'] }),
      syncWaitMs: 500,
    });
    await core.call('connect', { profile: 'local' });

    const writeEntered = Promise.withResolvers();
    const confirmWrite = Promise.withResolvers();
    let writeCount = 0;
    const origExec = body.execute.bind(body);
    body.execute = async (id, args, ctx) => {
      if (id === 'mc.use') {
        writeCount++;
        if (writeCount === 1) {
          writeEntered.resolve();
          // Simulate already-sending 763 transaction: ignore softYieldSignal, confirm normally on server receipt!
          return await confirmWrite.promise;
        }
        return origExec(id, args, ctx);
      }
      return origExec(id, args, ctx);
    };

    const jobCall = core.call('run_script', {
      request_id: 'yield-inflight-1',
      code: `
        const a = await mc.use({ via: 'block', held: 'stone_hoe', aim: { pos: { x: 1, y: 63, z: 0 } } });
        const b = await mc.use({ via: 'block', held: 'stone_hoe', aim: { pos: { x: 2, y: 63, z: 0 } } });
        return { a, b };
      `,
    });
    await writeEntered.promise;
    body.playerChat('ZSHqwert', '别挖了，先回家');
    const qSeq = core.events.seq;

    // Give event loop a tick; soft-yield must NOT fail in-flight write #1 before receipt arrives.
    await new Promise((r) => setTimeout(r, 25));
    confirmWrite.resolve({ status: 'ok', dispatch: 'sent', confirmed: true, effects: 'confirmed' });

    const res = await jobCall;
    const jobId = res.job_id;
    const terminal = res.final_event_seq ? res : await core.jobs.get(jobId).done;
    assert.equal(writeCount, 1, 'second write must NOT dispatch after soft-yield');
    assert.equal(terminal.state, 'stopped');
    assert.equal(terminal.reason, 'owner_query_yield');
    assert.equal(terminal.effects, 'confirmed', 'cleanly settled atomic 763 write must NOT become unknown');
    assert.equal(core.stopLatch.halted, false);
    await core.call('say', { request_id: 'ack-inflight-1', text: '好，我改走水路', reply_to: qSeq });
    await core.close();
  }

  // 3. Genuine packet loss during soft-yield STILL preserves honest effects:'unknown'.
  {
    const body = new FakeBodyAdapter();
    const core = new DaemonCore({
      body,
      runner: new ScriptRunner({ overrideDir: null }),
      owners: new OwnerRegistry({ owners: ['ZSHqwert'] }),
      syncWaitMs: 500,
    });
    await core.call('connect', { profile: 'local' });

    const writeEntered = Promise.withResolvers();
    const lostPacket = Promise.withResolvers();
    body.execute = async (id, args, ctx) => {
      if (id === 'mc.use') {
        writeEntered.resolve();
        return await lostPacket.promise;
      }
      return { status: 'ok', effects: 'confirmed' };
    };
    const jobCall = core.call('run_script', {
      request_id: 'yield-unknown-1',
      code: `return await mc.use({ via: 'block', held: 'stone_hoe', aim: { pos: { x: 1, y: 63, z: 0 } } });`,
    });
    await writeEntered.promise;
    body.playerChat('ZSHqwert', '换个地方先种小麦');
    await new Promise((r) => setTimeout(r, 15));
    lostPacket.resolve({ status: 'unconfirmed', dispatch: 'sent', confirmed: false, effects: 'unknown', reason: 'confirm_timeout' });

    const res = await jobCall;
    const terminal = res.final_event_seq ? res : await core.jobs.get(res.job_id).done;
    assert.equal(terminal.state, 'stopped');
    assert.equal(terminal.effects, 'unknown');
    assert.equal(core.stopLatch.halted, false);
    await core.close();
  }

  // 4. Factual Tier-1 query (local_answered:true) during active job does NOT stop/yield the running job!
  {
    const body = new FakeBodyAdapter();
    const chats = [];
    const origChat = body.chat.bind(body);
    body.chat = async (t) => { chats.push(t); return origChat(t); };
    const core = new DaemonCore({
      body,
      runner: new ScriptRunner({ overrideDir: null }),
      owners: new OwnerRegistry({ owners: ['ZSHqwert'] }),
      syncWaitMs: 500,
    });
    await core.call('connect', { profile: 'local' });

    const call = core.call('run_script', {
      request_id: 'factual-no-yield',
      code: `await mc.wait({ durationMs: 80 }); return 'kept-going';`,
    });
    await new Promise((r) => setTimeout(r, 15));
    body.playerChat('ZSHqwert', '你在哪？');
    const res = await call;
    assert.equal(res.state, 'ok');
    assert.equal(res.returned, 'kept-going');
    assert.ok(chats.some((c) => /\(\d+,\s*\d+,\s*\d+\)/.test(c)));
    await core.close();
  }
});

async function pipelineTestRig(t, options={}) {
  const { body,core }=await createM3CTestCore(t,{ ...options,coreOpts:{ ambientChat:false } });
  const run=(request_id,pipeline)=>core.call('run_script',{ request_id,pipeline });
  const start=(...steps)=>run('start',{ op:'start',steps,silent:true });
  const resume=({ plan_id,plan_rev })=>run('resume',{ op:'resume',plan_id,expected_rev:plan_rev });
  return { body,core,start,resume };
}

test('pipeline write proof retries dry notSent errors but does not replay compound or uncertain writes', async t=>{
  for (const [name,details,unknown] of [
    ['dry',{ dispatch:'notSent' },false],
    ['compound edit',{ dispatch:'notSent',effects:'confirmed',edits:{ placed:1 } },false],
    ['in doubt',{ dispatch:'inDoubt' },true],
    ['active fence',{ dispatch:'notSent',effects:'confirmed',fenced:true },true],
    ['dirty cursor',{ dispatch:'notSent',effects:'confirmed',cursorUnknown:true },true],
  ]) await t.test(name,async t=>{
    const { body,core,start,resume }=await pipelineTestRig(t);
    const pos={ x:1,y:64,z:0 }, write='mc.use({via:"held"})';
    let writes=0;
    body.execute=()=>{
      if (++writes===1) throw new ContractError(E.NO_PATH,'Write blocked.',{ details });
      body.setBlock(pos,'stone');
      return { dispatch:'sent',effects:'confirmed' };
    };
    const receipt=await start({ id:'work',expect:{ block:'stone',pos },
      code:unknown ? `return await Promise.allSettled([${write},${write}]);` : `await ${write};` });
    const checkpoint=core.plans.get(receipt.plan_id).steps[0].checkpoint;
    assert.equal(receipt.plan_state,'needs_attention');
    assert.equal(writes,1,'uncertainty must fence a queued write');
    assert.equal(checkpoint.dispatched,name!=='dry');
    assert.equal(checkpoint.unresolvedDispatch,unknown);
    assert.equal(receipt.effects,unknown ? 'unknown' : 'partial');
    assert.equal(receipt.blocker.requires_revision,name!=='dry');
    if (name==='dry') {
      assert.equal((await resume(receipt)).plan_state,'completed');
      assert.equal(writes,2,'resume retries the dry step instead of skipping it');
    } else {
      await assert.rejects(resume(receipt),{ code:E.BAD_ARGUMENT });
    }
  });
});

test('pipeline advancing steps wait for runner handoff before both playbook and code steps', async t=>{
  const handoffs=['survey','next'].map(step=>({
    step,entered:Promise.withResolvers(),release:Promise.withResolvers(),
  }));
  const [beforeSurvey,beforeNext]=handoffs, order=[];
  let waitCount=0;
  const runner={
    start(source) {
      order.push(source.playbook ?? source);
      const returned=source.playbook ? { status:'ok',kind:'blocks',count:0,candidates:[] } : null;
      const done=Promise.resolve({ state:'ok',effects:'confirmed',returned });
      return { done,stop:()=>done };
    },
    waitForHandoff() {
      const { step,entered,release }=handoffs[waitCount++];
      order.push(`handoff:${step}`);
      entered.resolve();
      return release.promise;
    },
  };
  const { start }=await pipelineTestRig(t,{ runner,bodyOpts:{ inventory:{ dirt:1 } } });
  const expect={ item:'dirt',min:1 };
  const running=start({ id:'first',code:'return 1;',expect },{ id:'survey',playbook:'survey' },
    { id:'next',code:'return 2;',expect });
  try {
    await Promise.race([beforeSurvey.entered.promise,running]);
    await new Promise(setImmediate);
    assert.deepEqual(order,['return 1;','handoff:survey']);
    beforeSurvey.release.resolve();

    await Promise.race([beforeNext.entered.promise,running]);
    await new Promise(setImmediate);
    assert.deepEqual(order,['return 1;','handoff:survey','survey','handoff:next']);
  } finally {
    for (const { release } of handoffs) release.resolve();
  }
  assert.equal((await running).plan_state,'completed');
  assert.deepEqual(order,['return 1;','handoff:survey','survey','handoff:next','return 2;']);
});

test('pipeline validates a consumed ref before another write, not after a finished step', async t=>{
  for (const secondWrite of [false,true]) await t.test(secondWrite ? 'next write is fenced' : 'final step verifies',async t=>{
    const { body,core,start }=await pipelineTestRig(t,{ bodyOpts:{ inventory:{ wheat_seeds:1 } } });
    const pos={ x:1,y:64,z:0 }, write='await mc.use({via:"held",held:planInputs.seed});';
    let writes=0,reflex,lease;
    body.execute=async (_cap,args,ctx)=>{
      if (!ctx.isReflex && ++writes===1) {
        assert.equal(args.held,'wheat_seeds');
        const interrupted=new Promise(resolve=>ctx.signal.addEventListener('abort',resolve,{ once:true }));
        lease=core.active.lease;
        body.inventory.wheat_seeds=0;
        body.setBlock(pos,'wheat');
        reflex=core.runReflex({ id:'mc.use',args:{ via:'held' },tier:AUTONOMY_TIERS.BODY_MAINTENANCE,
          epoch:core.epoch,stopGeneration:core.stopLatch.stopGeneration,urgent:true });
        await interrupted;
      }
      return { status:'ok',dispatch:'sent',effects:'confirmed' };
    };
    const receipt=await start({ id:'stock',code:'return null;',expect:{ item:'wheat_seeds',min:1 } },{
      id:'plant',inputs:{ seed:{ $ref:'stock.item' } },code:secondWrite ? write+write : write,expect:{ block:'wheat',pos },
    });
    await reflex;
    assert.equal(lease.pauses,1);
    assert.equal(writes,1);
    if (secondWrite) {
      assert.equal(receipt.plan_state,'needs_attention');
      assert.equal(receipt.blocker.reason,'stale_reference');
      assert.equal(receipt.blocker.requires_revision,true);
    } else {
      assert.equal(receipt.plan_state,'completed');
      const status=await core.call('status',{ plan_id:receipt.plan_id });
      assert.deepEqual(status.confirmed_outputs.plant.anchor,pos);
    }
  });
});

test('a reflex-paused inline step preserves its error even when the host expectation matches', async t=>{
  const { body,core,start }=await pipelineTestRig(t);
  const pos={ x:1,y:64,z:0 };
  let writes=0;
  body.execute=()=>{
    if (++writes===1) {
      body.setBlock(pos,'stone');
      return { dispatch:'sent',effects:'confirmed' };
    }
    return { dispatch:'notSent',reason:'paused_by_reflex',effects:'confirmed' };
  };
  const receipt=await start({ id:'work',expect:{ block:'stone',pos },code:`
    await mc.use({via:'held'});
    await mc.use({via:'held'});
    throw Error('inline script failed after pause');
  ` });
  assert.equal(writes,2);
  assert.equal(receipt.state,'error');
  assert.equal(receipt.error.message,'inline script failed after pause');
  assert.equal(receipt.blocker.requires_revision,true);
  assert.deepEqual((await core.call('status',{ plan_id:receipt.plan_id })).confirmed_outputs,{});
});

test('an owner-yielded inline STOPPED result is verified only with a live host expectation', async t=>{
  for (const withExpect of [false,true]) await t.test(withExpect ? 'proved' : 'no expectation',async t=>{
    const { body,core,start }=await pipelineTestRig(t);
    const pos={ x:1,y:64,z:0 };
    if (!withExpect) {
      // Public validation requires expect; exercise the execution guard on an internal step without it.
      const resolve=core._resolvePlanStep.bind(core);
      t.mock.method(core,'_resolvePlanStep',(plan,step)=>({ ...resolve(plan,step),expect:undefined }));
    }
    body.execute=()=>{
      core._requestOwnerSoftYield(core.active);
      body.setBlock(pos,'stone');
      return { dispatch:'sent',effects:'confirmed' };
    };
    const receipt=await start({ id:'work',code:'await mc.use({via:"held"});',expect:{ block:'stone',pos } });
    assert.equal(receipt.state,'stopped');
    assert.equal(receipt.error,undefined);
    assert.equal(receipt.plan_state,'owner_hold');
    assert.equal(receipt.blocker.requires_revision,!withExpect);
    const status=await core.call('status',{ plan_id:receipt.plan_id });
    assert.deepEqual(status.confirmed_outputs,withExpect ? { work:{ effects:'confirmed',anchor:pos } } : {});
  });
});

test('an owner-held stock objective cannot resume past a write with unknown effects', async t=>{
  const runner={ start({ dispatch }) {
    const done=dispatch('mc.dig',{ pos:{ x:1,y:64,z:0 } }).then(result=>({ state:'stopped',effects:result.effects }));
    return { done,softYield:()=>done,stop:()=>done };
  } };
  const { body,core,start,resume }=await pipelineTestRig(t,{ runner,bodyOpts:{ inventory:{ dirt:1 } } });
  let writes=0;
  body.execute=()=>{
    writes++;
    core._requestOwnerSoftYield(core.active);
    return { dispatch:'inDoubt',effects:'unknown' };
  };
  const receipt=await start({ id:'gather',playbook:'gather',params:{ item:'dirt',net_gain:1 } });
  const job=core.jobs.get(receipt.job_id);
  assert.equal(job.yieldRequested,true);
  assert.ok(job.stepCheckpoint.inventoryBaseline);
  assert.equal(job.planBlocker.requires_revision,true,'the held checkpoint itself requires revision');
  assert.equal(receipt.plan_state,'needs_attention');
  assert.equal(receipt.effects,'unknown');
  assert.equal(receipt.blocker.requires_revision,true);
  await assert.rejects(resume(receipt),{ code:E.BAD_ARGUMENT });
  assert.equal(writes,1);
});

test('V6 B1: memory tool persists home across DaemonCore reload, searches knowledge, and emits decision_needed on job completion unless StopLatch halted', async t=>{
  const { mkdtempSync, rmSync }=await import('node:fs');
  const { tmpdir }=await import('node:os');
  const { join }=await import('node:path');
  const memDir=mkdtempSync(join(tmpdir(),'gvo-b1-daemon-'));
  t.after(()=>rmSync(memDir,{ recursive:true,force:true }));

  const body1=new FakeBodyAdapter({ inventory:{ oak_log:4 } });
  const core1=new DaemonCore({ body:body1,memoryDir:memDir });
  t.after(()=>core1.close());
  await core1.call('connect',{ profile:'local' });

  const know=await core1.call('memory',{ action:'knowledge_search',query:'钻石' });
  assert.ok(Array.isArray(know.results) && know.results.length>=1);

  await core1.call('memory',{ action:'mark_landmark',id:'home',label:'home',kind:'home',pos:{ x:12,y:64,z:-8 },dimension:'overworld' });
  await core1.call('memory',{
    action:'project_set',
    intent:'备好铁装',
    milestones:[{ id:'m1',title:'挖铁',done:false }],
  });
  await core1.close();

  // Reload in fresh DaemonCore instance using same memoryDir
  const body2=new FakeBodyAdapter({ inventory:{ oak_log:4 } });
  const core2=new DaemonCore({ body:body2,memoryDir:memDir });
  t.after(()=>core2.close());
  await core2.call('connect',{ profile:'local' });
  const world=await core2.call('memory',{ action:'world_get' });
  assert.equal(world.home?.x,12);
  assert.equal(world.home?.y,64);
  assert.equal(world.home?.z,-8);
  assert.equal(core2._profileHints().home.x,12);

  const beforeCursor=core2.events.seq;
  const res=await core2.call('run_script',{ code:'return { ok: true }',request_id:'b1-wake-1' });
  assert.equal(res.state,'ok');
  const evs=await core2.call('get_events',{ after:beforeCursor,wait_s:0,wait_mode:'attention' });
  assert.ok(evs.events.some(e=>e.type==='decision_needed'),'expected decision_needed wake after job completion');

  // Halted StopLatch suppresses decision_needed
  await core2.call('stop');
  const afterStopCursor=core2.events.seq;
  core2.projectManager.setProject({ intent:'停机后不该唤醒',milestones:[{ id:'m2',title:'等指令',done:false }] });
  const evs2=await core2.call('get_events',{ after:afterStopCursor,wait_s:0,wait_mode:'attention' });
  assert.equal(evs2.events.some(e=>e.type==='decision_needed'),false);
});

