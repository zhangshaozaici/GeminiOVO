import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { DaemonCore,EventLog,PrivateHttpServer } from '../../dist/daemon/index.js';
import { DaemonClient,StdioMcpBridge } from '../../dist/bridge/index.js';
import { ContractError,ERROR_CODES as E,LIMITS,MCP_TOOLS,MCP_TOOL_NAMES } from '../../dist/contracts/index.js';
import { CommandPolicy, OwnerRegistry } from '../../dist/policy/index.js';

const pos=(x,y=64,z=0)=>({x,y,z});
const ref=(id,key='anchor')=>({ $ref:`${id}.${key}` });
const ok=(returned=null)=>({ state:'ok',effects:'confirmed',returned });
const readStep=(id,expect={ item:'wheat_seeds',min:1 })=>({ id,code:'return true;',expect });
const turn=()=>new Promise(setImmediate);

async function rig(t,options={}) {
  const body=new FakeBodyAdapter({ position:pos(0.5,64,0.5),inventory:{ wheat_seeds:2 } });
  const core=new DaemonCore({ body,owners:new OwnerRegistry({ owners:['Alex'] }),ambientChat:false,...options });
  t.after(()=>core.close());
  await core.call('connect',{ profile:'local' });
  const start=(request_id,steps,opts)=>core.call('run_script',{ request_id,pipeline:{ op:'start',steps,silent:true } },opts);
  const revise=(request_id,plan_id,expected_rev,tail)=>core.call('run_script',{ request_id,pipeline:{ op:'revise',plan_id,expected_rev,tail } });
  const resume=(request_id,plan_id,expected_rev)=>core.call('run_script',{ request_id,pipeline:{ op:'resume',plan_id,expected_rev } });
  const status=plan_id=>core.call('status',{ plan_id });
  return { body,core,start,revise,resume,status };
}

test('four farm steps run under one lease and one MCP call; both workers consume a live typed crop anchor',async t=>{
  const { core,body,start,status }=await rig(t);
  const crop=pos(1), soil=pos(1,63);
  body.setBlock(crop,'wheat',{age:7}); body.setBlock(soil,'farmland');
  const calls=t.mock.method(core,'call');
  const leases=new Set(), rpc=body.execute.bind(body);
  body.execute=(id,args,ctx)=>{
    leases.add(core.arbiter.lease);
    return rpc(id,args,ctx);
  };
  const receipt=await start('farm',[
    { id:'survey',playbook:'survey',params:{ targets:['wheat'],props:{age:7},radius:6,avoidHazards:false,cluster:false } },
    { id:'approach',playbook:'travel',params:{ near:ref('survey'),range:3 } },
    { id:'inspect',inputs:{ crop:ref('survey') },code:`
      const live = await mc.observe({ what:'blocks', positions:[planInputs.crop], includeProps:true });
      if (live.blocks[0].properties.age !== 7) throw Error('wrong crop');
    `,expect:{ block:'wheat',pos:ref('survey'),props:{age:7} } },
    { id:'harvest',playbook:'tend',params:{ crop:'wheat',radius:6,limit:1,replant:false },expect:{ block:'air',pos:crop } },
  ]);
  assert.equal(receipt.plan_state,'completed',JSON.stringify(receipt));
  assert.equal(calls.mock.callCount(),1,'no inter-step MCP calls');
  assert.equal(leases.size,1);
  assert.ok(!leases.has(null),'the body never lost its plan lease during execution');
  const view=await status(receipt.plan_id);
  assert.deepEqual(Object.keys(view.confirmed_outputs),['survey','approach','inspect','harvest']);
  assert.deepEqual(view.confirmed_outputs.survey.anchor,crop);
  assert.deepEqual(view.confirmed_outputs.inspect.anchor,crop);
  assert.equal(view.confirmed_outputs.harvest.confirmed,1);
  assert.equal(body.blockAt(crop),'air');
  assert.deepEqual(view.remaining_tail,[]);
  assert.ok(view.remaining_budget.writes<400 && view.remaining_budget.reads<1600);
});

test('site survey hands off to a bucket pour and tend checks the live water source',async t=>{
  for (const stale of [false,true]) await t.test(stale ? 'flowing water invalidates the ref' : 'two handovers in one call',async t=>{
    const { core,body,start,status }=await rig(t);
    const site=pos(-1,63,-1), soil=pos(0,63,-1), crop=pos(0,64,-1);
    body.setBlock(site,'dirt');
    body.setBlock(soil,'farmland');
    body.inventory.water_bucket=1;
    const calls=t.mock.method(core,'call');
    const execute=body.execute.bind(body);
    t.mock.method(body,'execute',async (id,args,ctx)=>{
      const receipt=await execute(id,args,ctx);
      if (id==='mc.use' && args.held==='water_bucket') {
        assert.deepEqual(args.aim.fluidSource,site);
        assert.equal(receipt.status,'ok');
        body.setBlock(site,'water',{ level:0 });
        body.inventory.water_bucket--;
        body.inventory.bucket=1;
      }
      return receipt;
    });
    if (stale) {
      const append=core.events.append.bind(core.events);
      t.mock.method(core.events,'append',(type,fields,options)=>{
        const event=append(type,fields,options);
        if (type==='plan_progress' && fields.step_id==='water') body.setBlock(site,'water',{ level:1 });
        return event;
      });
    }
    const receipt=await start('irrigate',[
      { id:'site',playbook:'survey',params:{ kind:'site',footprint:'3x3',radius:1 } },
      { id:'water',playbook:'place',params:{ mode:'fluid',pos:ref('site'),excavate:true } },
      { id:'farm',playbook:'tend',params:{ action:'plant',crop:'wheat',area:{ min:site,max:soil },waterCenter:ref('water') } },
    ]);
    assert.equal(receipt.plan_state,stale ? 'needs_attention' : 'completed',JSON.stringify(receipt));
    assert.equal(calls.mock.callCount(),1,'no model or MCP turn between steps');
    const view=await status(receipt.plan_id);
    assert.deepEqual(view.confirmed_outputs.site.anchor,site);
    assert.deepEqual(view.confirmed_outputs.water.anchor,site);
    assert.equal(body.inventory.bucket,1);
    if (stale) {
      assert.equal(receipt.blocker.reason,'stale_reference');
      assert.equal(view.remaining_tail[0].id,'farm');
      assert.equal(body.blockAt(crop),'air');
    } else {
      assert.equal(view.confirmed_outputs.farm.confirmed,1);
      assert.equal(body.blockAt(crop),'wheat');
    }
  });
});

test('mixed forms, forward refs and custom code without a host predicate fail before admission',async t=>{
  const { core,start }=await rig(t);
  const check=steps=>assert.rejects(start('not-admitted',steps),{code:E.BAD_ARGUMENT});
  await check([{id:'noEvidence',code:'return true;'}]);
  await check([readStep('repeat'),readStep('repeat')]);
  await check([{ ...readStep('forward'),inputs:{crop:ref('later')} },readStep('later')]);
  await check([{ ...readStep('mixed'),playbook:'survey' }]);
  await assert.rejects(core.call('run_script',{request_id:'not-admitted',code:'return true;',
    pipeline:{op:'start',steps:[readStep('one')]}}),{code:E.BAD_ARGUMENT});
  assert.equal(core.arbiter.lease,null);
  assert.equal(core.plans.size,0);
});

test('a stale inventory reference blocks its consumer; worker-returned claims cannot satisfy expect',async t=>{
  const { core,body,start,revise,resume,status }=await rig(t);
  const physical=body.execute.bind(body);
  body.execute=(id,args,ctx)=>{
    if (id!=='mc.use') return physical(id,args,ctx);
    body.inventory.wheat_seeds=0;
    return { status:'ok',effects:'confirmed' };
  };
  const receipt=await start('stale',[
    readStep('seeds'),
    { id:'consume',code:"await mc.use({ via:'held' });",expect:{ block:'air',pos:pos(1) } },
    { id:'useSeeds',code:"throw Error('stale reference admitted');",inputs:{ seed:ref('seeds','item') },expect:{ block:'air',pos:pos(1) } },
  ]);
  assert.equal(receipt.plan_state,'needs_attention');
  assert.equal(receipt.blocker.reason,'stale_reference');
  assert.equal(receipt.blocker.requires_revision,true);
  assert.equal(receipt.effects,'confirmed');
  assert.notEqual(receipt.error.code,E.UNCONFIRMED_EFFECT);
  assert.equal((await status(receipt.plan_id)).remaining_tail[0].id,'useSeeds','reference validation precedes launch');
  await revise('correct-ref',receipt.plan_id,1,[{ ...readStep('useSeeds'), expect:{ item:'wheat_seeds',min:1 },code:"return { item:'wheat_seeds', count:99 };" }]);
  const resumed=await resume('verify-host',receipt.plan_id,2);
  assert.equal(resumed.plan_state,'needs_attention');
  assert.equal(resumed.blocker.reason,'objective_unverified');
  assert.deepEqual(Object.keys((await status(receipt.plan_id)).confirmed_outputs),['seeds','consume']);
});

test('ok + escalate does not count as a verified playbook objective',async t=>{
  const started=[];
  const runner={ start(source) {
    started.push(source.playbook ?? source);
    const done=Promise.resolve(ok({ status:'escalate',reason:'protected_region',remaining:1 }));
    return { done,stop:()=>done };
  } };
  const { start,status }=await rig(t,{ runner });
  const res=await start('escalation',[{ id:'survey',playbook:'survey' },readStep('next')]);
  assert.equal(res.state,'error');
  assert.equal(res.plan_state,'needs_attention');
  assert.equal(res.blocker.reason,'protected_region');
  const view=await status(res.plan_id);
  assert.deepEqual(started,['survey']);
  assert.deepEqual(view.confirmed_outputs,{});
  assert.deepEqual(view.remaining_tail.map(s=>s.id),['next']);
});

test('drop recovery completes only on self-pickup, even when the same item enters stock anyway',async t=>{
  const { body,start,status }=await rig(t);
  const origin={...body.pos}, item='iron_ore';
  const drop={ id:23,item,count:1,spawnSeq:8,pos:pos(1.5) };
  const snapshot=body.snapshot.bind(body), execute=body.execute.bind(body);
  body.snapshot=()=>({...snapshot(),lastDeathHint:{ pos:origin,dimension:'overworld',source:'observed_pose',at:12,hintOnly:true }});
  let selfPickup=false;
  body.execute=(id,args,ctx)=>{
    if (id==='mc.find' && args.kind==='drops') {
      assert.deepEqual(args.origin,origin);
      return [drop];
    }
    if (id==='mc.move' && args.entityId===drop.id) {
      assert.deepEqual([args.route,args.maxBreak,args.maxPlace],['safe',0,0]);
      body.inventory[item]=(body.inventory[item] ?? 0)+1;
      const proof={ effects:'confirmed',dispatch:'sent' };
      return selfPickup
        ? { ...proof,status:'ok',collected:true,reached:true,inventoryDelta:{ item,delta:1 } }
        : { ...proof,status:'blocked',collectedByOther:true,reason:'collected_by_other' };
    }
    return execute(id,args,ctx);
  };
  const steps=[{id:'recover',playbook:'gather',params:{recoverDrops:true,item,count:1}}];
  const foreign=await start('foreign-pickup',steps);
  assert.equal(foreign.plan_state,'needs_attention');
  assert.equal(foreign.blocker.reason,'collected_by_other');
  assert.deepEqual((await status(foreign.plan_id)).confirmed_outputs,{});
  assert.equal(body.snapshot().inventory[item],1);

  selfPickup=true;
  const recovered=await start('self-pickup',steps);
  assert.equal(recovered.plan_state,'completed',JSON.stringify(recovered));
  assert.deepEqual(recovered.returned.drops,{ recovered:1,vanished:0,foreign:0 });
  assert.deepEqual((await status(recovered.plan_id)).confirmed_outputs.recover.confirmed,{ [item]:1 });
});

test('travel spends the full journey or explicit hop allowance without exceeding mc.move limits',async t=>{
  const baseAnchor={ ...pos(8),dimension:'overworld',radius:24 };
  const { body,start }=await rig(t,{ profileMeta:{ baseAnchor } });
  const execute=body.execute.bind(body);
  const edits=(broken,placed)=>({broken,placed});
  const cases=[
    { key:'surface',params:{intent:'surface'},end:pos(8),
      legs:[edits(32,24),edits(32,24),edits(32,12),edits(1,1)],caps:[[32,32],[32,32],[32,16],[32,4]],total:edits(97,61) },
    { key:'overland',params:{intent:'overland',overland:{...pos(8,72),range:0}},end:pos(8.5,65,.5),
      legs:[edits(0,0)],caps:[[32,32]],total:edits(0,0) },
    { key:'level',params:{intent:'level',level:{y:64}},end:pos(8,65),reason:'out_of_reach',
      legs:[edits(32,1),edits(0,0)],caps:[[32,32],[32,32]] },
    { key:'point',params:{to:pos(20),maxBreak:64,maxPlace:48},end:pos(20),
      legs:[edits(32,32),edits(1,1)],caps:[[32,32],[32,16]],total:edits(33,33) },
    { key:'zero',params:{intent:'surface',maxBreak:0,maxPlace:0},end:pos(8),
      legs:[edits(0,0)],caps:[[0,0]],total:edits(0,0) },
    { key:'home',params:{intent:'retreat_home'},end:pos(8),
      legs:[edits(0,0)],caps:[[0,0]],total:edits(0,0) },
  ];
  for (const {key,params,end,legs,caps,total,reason} of cases) {
    body.pos=pos(0);
    const calls=[];
    body.execute=(id,args,ctx)=>{
      if (id!=='mc.move') return execute(id,args,ctx);
      const index=calls.length;
      calls.push([args.maxBreak,args.maxPlace]);
      if (key==='home') assert.deepEqual(args.to,end);
      const reached=index===legs.length-1;
      body.pos=reached ? end : pos(index+1);
      return { status:reached ? 'ok' : 'partial',effects:reached ? 'confirmed' : 'partial',dispatch:'sent',
        reached,pos:body.pos,edits:legs[index],...(!reached && {reason:'edit_budget'}) };
    };
    const result=await start(key,[{ id:'travel',playbook:'travel',params }]);
    assert.deepEqual(calls,caps,key);
    if (reason) {
      assert.equal(result.plan_state,'needs_attention');
      assert.equal(result.blocker.reason,reason);
    } else {
      assert.equal(result.plan_state,'completed',JSON.stringify(result));
      assert.deepEqual(result.returned.pos,end);
      assert.deepEqual(result.returned.edits,total);
    }
  }
});

test('a changed dig target does not spend the retry budget for the rest of the work face',async t=>{
  const { body,start }=await rig(t);
  body.inventory.iron_pickaxe=1;
  const first=pos(1), second=pos(2), dug=[];
  body.setBlock(first,'coal_ore');
  body.setBlock(second,'coal_ore');
  const execute=body.execute.bind(body);
  body.execute=(id,args,ctx)=>{
    if (id==='mc.move' && args.work) {
      return { status:'ok',effects:'confirmed',reached:true,pos:body.pos,
        coveredIds:args.work.targets.map(p=>[p.x,p.y,p.z].join(',')) };
    }
    if (id==='mc.dig') {
      dug.push(args.pos);
      if (args.pos.x===first.x) {
        body.setBlock(first,'air');
        return { status:'blocked',effects:'confirmed',dispatch:'notSent',reason:'target_changed' };
      }
    }
    return execute(id,args,ctx);
  };
  const result=await start('changed',[{id:'mine',playbook:'gather',params:{item:'coal',net_gain:1,maxRetries:0}}]);
  assert.equal(result.plan_state,'completed',JSON.stringify(result));
  assert.deepEqual(dug,[first,second]);
  assert.equal(result.returned.confirmedByItem.coal,1);
});

test('unknown effects fence even later RPCs in the same code step; recovery needs a new revision and attempt',async t=>{
  const { core,body,start,status,revise,resume }=await rig(t);
  let writes=0;
  body.execute=()=>{ writes++; return { status:'unconfirmed',effects:'unknown',dispatch:'sent' }; };
  const res=await start('unknown',[
    { ...readStep('work'),code:`await mc.use({ via:'held' }); try { await mc.use({ via:'held' }); } catch {}` },
    readStep('next'),
  ]);
  assert.equal(res.effects,'unknown');
  assert.equal(res.plan_state,'needs_attention');
  assert.equal(res.blocker.reason,'unknown_effects');
  assert.equal(writes,1,'no more 763 writes after an unknown receipt');
  const previous=await core.call('status',{job_id:res.job_id});
  await assert.rejects(resume('premature',res.plan_id,1),{code:E.BAD_ARGUMENT});
  await assert.rejects(revise('empty',res.plan_id,1,[]),{code:E.BAD_ARGUMENT});
  const current=await revise('repair',res.plan_id,1,[readStep('recover'),readStep('next')]);
  assert.equal(current.plan_rev,2);
  await assert.rejects(revise('remove-recovery',res.plan_id,2,[]),{code:E.BAD_ARGUMENT});
  const recovered=await resume('recover',res.plan_id,2);
  assert.equal(recovered.plan_state,'completed');
  assert.notEqual(recovered.job_id,res.job_id);
  assert.equal(recovered.effects,'confirmed');
  assert.equal((await status(res.plan_id)).effects,'unknown','recovery does not erase cumulative uncertainty');
  assert.deepEqual(await core.call('status',{job_id:res.job_id}),previous);
  assert.equal(writes,1,'resume never replayed the uncertain step');
});

test('local objective survives five dry reflex pauses and a known partial; an unknown write fences the queued tail', async t=>{
  const { core,body,start,status }=await rig(t);
  body.inventory.dirt=7;
  const runner=core.runner, execute=body.execute.bind(body), attempts=[];
  const runnerStart=runner.start.bind(runner);
  let pauses=0,digs=0,writes=0;
  t.mock.method(runner,'start',(source,rpc,opts)=>{
    if (!source.playbook) return runnerStart(source,rpc,opts);
    const done=Promise.resolve().then(async()=>{
      attempts.push([source.params.net_gain,source.runtimeCtx.checkpoint.bookState?.blocksBrokenUsed ?? 0]);
      const receipt=await source.dispatch('mc.dig',{ pos:pos(1) });
      if (receipt.reason==='paused_by_reflex') {
        return { ...ok({ status:'blocked',reason:receipt.reason,remaining:5 }),effects:receipt.effects };
      }
      if (receipt.effects==='partial') {
        return { ...ok({ status:'partial',remaining:4,confirmed:{ dirt:2 } }),effects:'partial' };
      }
      return ok({ status:'ok',remaining:0,confirmed:{ dirt:3 } });
    });
    return { done,stop:()=>done };
  });
  body.execute=async(id,args,ctx)=>{
    if (ctx.isReflex) return { status:'ok',effects:'confirmed' };
    if (id==='mc.dig') {
      if (++digs<=5) {
        const aborted=new Promise(resolve=>ctx.signal.addEventListener('abort',resolve,{ once:true }));
        void core.runReflex({ id:'mc.use',args:{ via:'held' },tier:AUTONOMY_TIERS.BODY_MAINTENANCE,
          epoch:core.epoch,stopGeneration:core.stopLatch.stopGeneration,urgent:true });
        await aborted;
        pauses++;
        ctx.mutationRecord.markInput();
        ctx.mutationRecord.recordObservedPose(body.snapshot().pos);
        return { status:'blocked',reason:'aborted',dispatch:'sent',effects:'confirmed' };
      }
      const obtained=digs===6 ? 2 : 3;
      body.inventory.dirt+=obtained;
      return { status:digs===6 ? 'partial' : 'ok',dispatch:'sent',effects:digs===6 ? 'partial' : 'confirmed',broken:true,obtained };
    }
    if (id==='mc.use') {
      writes++;
      ctx.mutationRecord.beginMutation({kind:'slot'});
      return { dispatch:'sent',effects:'confirmed' };
    }
    return execute(id,args,ctx);
  };
  const receipt=await start('residual',[
    { id:'gather',playbook:'gather',params:{ item:'dirt',net_gain:5,maxBreakBudget:2 } },
    { ...readStep('uncertain'),code:`await Promise.allSettled([mc.use({via:'held'}),mc.use({via:'held'})]);` },
    readStep('notReached'),
  ]);
  const view=await status(receipt.plan_id);
  assert.equal(pauses,5);
  assert.deepEqual(attempts,[[5,0],[5,0],[5,0],[5,0],[5,0],[5,0],[3,1]]);
  assert.deepEqual(view.confirmed_outputs,{ gather:{ effects:'confirmed',confirmed:{ dirt:5 } } });
  assert.equal(body.inventory.dirt,12);
  assert.equal(writes,1,'queued writes must not reach the body');
  assert.equal(receipt.effects,'unknown');
  assert.equal(receipt.blocker.step_id,'uncertain');
  assert.equal(receipt.blocker.requires_revision,true);
});

test('inline code is never replayed after a dispatched reflex pause; a live host expect can finish the step', async t=>{
  for (const complete of [true,false]) await t.test(complete ? 'expect proves completion' : 'explicit recovery',async t=>{
    const { core,body,start }=await rig(t);
    const physical=body.execute.bind(body);
    let starts=0,writes=0;
    body.execute=(cap,args,ctx)=>{
      if (cap!=='mc.use') return physical(cap,args,ctx);
      if (++writes===1 && complete) body.setBlock(pos(1),'dirt');
      return writes===1 ? { dispatch:'sent',effects:'confirmed',status:'ok' }
        : { reason:'paused_by_reflex',dispatch:'notSent',effects:'confirmed',status:'blocked' };
    };
    const runnerStart=core.runner.start.bind(core.runner);
    t.mock.method(core.runner,'start',(...args)=>{ starts++; return runnerStart(...args); });
    const result=await start('inline-residual',[
      { id:'work',code:`await mc.use({via:'held'}); const r=await mc.use({via:'held'}); if (r.reason==='paused_by_reflex') return r;`,
        expect:{ block:'dirt',pos:pos(1) } },
      readStep('tail'),
    ]);
    assert.equal(result.plan_state,complete ? 'completed' : 'needs_attention',JSON.stringify(result));
    assert.equal(result.blocker?.requires_revision,complete ? undefined : true);
    assert.equal(starts,complete ? 2 : 1);
    assert.equal(writes,2);
  });
});

test('plan gather quotas retain per-item baselines and spent edits instead of trusting reported completion',async t=>{
  const { core,body,start,status }=await rig(t);
  body.inventory.dirt=7;
  const checkpoints=[];
  let calls=0;
  body.execute=()=>{
    if (++calls===1) {
      body.inventory.dirt++;
      return { dispatch:'sent',effects:'partial',edits:{ broken:1,placed:1 } };
    }
    body.inventory.cobblestone=2;
    return { dispatch:'sent',effects:'confirmed',broken:true };
  };
  t.mock.method(core.runner,'start',source=>{
    checkpoints.push(source.runtimeCtx.checkpoint.bookState);
    const done=source.dispatch('mc.move',{ to:pos(1) }).then(receipt=>({
      ...ok({ status:'ok',remaining:0,confirmedByItem:{ dirt:20,cobblestone:20 },
        bookState:{ blocksBrokenUsed:0,blocksPlacedUsed:0,quotaBaseline:{ dirt:0 } } }),
      effects:receipt.effects,
    }));
    return { done,stop:()=>done };
  });
  const receipt=await start('quotas',[{ id:'supplies',playbook:'gather',
    params:{ quotas:{ dirt:1,cobblestone:2 },basis:'net_gain',maxBreakBudget:2,maxPlaceBudget:1 } }]);
  assert.equal(receipt.plan_state,'completed',JSON.stringify(receipt));
  assert.equal(calls,2);
  assert.deepEqual(checkpoints.map(cp=>[cp.quotaBaseline,cp.blocksBrokenUsed,cp.blocksPlacedUsed]),[
    [{ cobblestone:0,dirt:7 },0,0],[{ cobblestone:0,dirt:7 },1,1],
  ]);
  assert.deepEqual((await status(receipt.plan_id)).confirmed_outputs.supplies.confirmed,{ dirt:1,cobblestone:2 });
});

test('a notSent error on the last action of a compound RPC does not make the inline step replayable',async t=>{
  const { body,start,resume }=await rig(t);
  let writes=0;
  body.execute=()=>{
    writes++;
    throw new ContractError(E.NO_PATH,'An earlier edit settled before the last action was blocked.',{
      details:{ dispatch:'notSent',effects:'confirmed',edits:{ placed:1 } },
    });
  };
  const receipt=await start('compound-error',[{ ...readStep('go'),code:`await mc.move({to:{x:3,y:64,z:0}});` }]);
  assert.equal(receipt.effects,'partial');
  assert.equal(receipt.blocker.requires_revision,true);
  await assert.rejects(resume('no-replay',receipt.plan_id,1),{code:E.BAD_ARGUMENT});
  assert.equal(writes,1);
});

test('a reflex can invalidate live references before the same worker attempts another write',async t=>{
  const { core,body,start }=await rig(t);
  let tries=0;
  body.execute=async(cap,_args,ctx)=>{
    if (ctx.isReflex) {
      body.inventory.wheat_seeds=0;
      return { status:'ok',effects:'confirmed' };
    }
    assert.equal(cap,'mc.use');
    tries++;
    const aborted=new Promise(resolve=>ctx.signal.addEventListener('abort',resolve,{ once:true }));
    void core.runReflex({ id:'mc.use',args:{ via:'held' },tier:AUTONOMY_TIERS.BODY_MAINTENANCE,
      epoch:core.epoch,stopGeneration:core.stopLatch.stopGeneration,urgent:true });
    await aborted;
    return { status:'blocked',reason:'aborted',dispatch:'notSent',effects:'confirmed' };
  };
  const receipt=await start('reflex-stale-ref',[readStep('stock'),{
    id:'plant',inputs:{ seed:ref('stock','item') },expect:{block:'air',pos:pos(1)},
    code:`await mc.use({via:'held'}); await mc.use({via:'held'});`,
  }]);
  assert.equal(tries,1);
  assert.equal(receipt.effects,'confirmed');
  assert.equal(receipt.plan_state,'needs_attention');
  assert.equal(receipt.blocker.reason,'stale_reference');
  assert.equal(receipt.blocker.requires_revision,true);
});

test('transfer resumes only the quantities not covered by scoped window receipts',async t=>{
  const { core,body,start,status }=await rig(t);
  const window={
    id:1,isPlayerInventory:false,inventoryStart:27,
    containerSlots:[{ slot:0,name:'coal' },{ slot:1,name:'dirt' }],playerSlots:[],
  };
  body.inspectWindow=()=>window;
  const attempts=[];
  t.mock.method(core.runner,'start',source=>{
    const params=structuredClone(source.params.items);
    attempts.push(params);
    const done=Promise.resolve().then(async()=>{
      const from=attempts.length-1;
      const result=await source.dispatch('mc.window',{ action:'move',from,to:27,count:2,windowId:1 });
      return { ...ok({ status:from===0 ? 'partial' : 'ok',remaining:99,confirmed:99 }),effects:result.effects };
    });
    return { done,stop:()=>done };
  });
  body.execute=(_cap,args)=>{
    const item=window.containerSlots[args.from].name;
    body.inventory[item]=(body.inventory[item]??0)+2;
    return { dispatch:'sent',effects:args.from===0 ? 'partial' : 'confirmed',count:2 };
  };
  const receipt=await start('per-item-transfer',[{ id:'fetch',playbook:'transfer',
    params:{ mode:'fetch',items:[{ item:'coal',count:2 },{ item:'dirt',count:2 }] } }]);
  assert.equal(receipt.plan_state,'completed',JSON.stringify(receipt));
  assert.deepEqual(attempts,[[{item:'coal',count:2},{item:'dirt',count:2}],[{item:'dirt',count:2}]]);
  assert.deepEqual((await status(receipt.plan_id)).confirmed_outputs.fetch.confirmed,{ coal:2,dirt:2 });
  assert.equal(receipt.returned.confirmed,4);
});

test('CAS changes only the unstarted tail; normalized lost-reply retries precede the revision check',async t=>{
  const { core,body,start,status,revise }=await rig(t);
  const entered=Promise.withResolvers(),settle=Promise.withResolvers();
  body.execute=async()=>{ entered.resolve(); await settle.promise; return { status:'ok',effects:'confirmed' }; };
  t.after(()=>settle.resolve());
  const controller=new AbortController();
  const steps=[{ ...readStep('first'),code:"await mc.use({ via:'held' });" },readStep('original')];
  const first=start('lost',steps,{ signal:controller.signal });
  await entered.promise;
  const { id,plan }=core.active;
  controller.abort();
  await assert.rejects(first,{code:E.INTERRUPTED});
  const tail=[{ id:'go',playbook:'travel',params:{ to:pos(1) } }];
  const edited=await revise('edit',plan.id,1,tail);
  assert.equal(edited.plan_rev,2);
  const editedView=await status(plan.id);
  assert.equal(editedView.current_step,'first');
  assert.equal(editedView.remaining_tail[0].id,'go');
  assert.equal(core.active.id,id);
  await assert.rejects(revise('replace-running',plan.id,2,[readStep('first')]),{code:E.BAD_ARGUMENT});
  await revise('edit-again',plan.id,2,[readStep('replacement')]);
  const same=await revise('edit',plan.id,1,[{ params:{ range:2,to:{z:0,y:64,x:1},route:'wilderness' },playbook:'travel',id:'go',version:1,silent:false }]);
  assert.deepEqual(same,edited,'replayed revise receipt stays original');
  await assert.rejects(revise('edit',plan.id,1,[readStep('different')]),{code:E.REQUEST_CONFLICT});
  await assert.rejects(revise('stale',plan.id,1,[readStep('different')]),{code:E.REQUEST_CONFLICT});
  settle.resolve();
  const found=await start('lost',steps);
  assert.equal(found.plan_id,plan.id);
  assert.equal(found.plan_rev,3,'receipt reports live plan revision after tail edits');
  assert.equal(found.job_id,id);
  assert.equal(found.plan_state,'completed');
  assert.deepEqual(Object.keys((await status(plan.id)).confirmed_outputs),['first','replacement']);
});

test('Tier-1 keeps the plan running; an owner correction drains exactly the in-flight write before owner_hold',async t=>{
  let chatTime=Date.now();
  const { core,body,start,resume,status }=await rig(t,{ commandPolicy:new CommandPolicy({ clock:()=>chatTime }) });
  const entered=Promise.withResolvers(),settle=Promise.withResolvers();
  t.after(()=>settle.resolve());
  const started=[], crop=pos(1), rpc=body.execute.bind(body);
  body.execute=async(id,args,ctx)=>{
    if (id!=='mc.use') return rpc(id,args,ctx);
    started.push(id);
    entered.resolve(ctx);
    await settle.promise;
    assert.equal(ctx.signal.aborted,false,'drain does not abort a dispatched 763 write');
    assert.equal(ctx.softYieldSignal.aborted,true,'admission closes before the receipt drains');
    body.setBlock(crop,'wheat');
    return { status:'ok',effects:'confirmed' };
  };
  const first=start('owner-start',[
    { id:'first',code:"await mc.use({ via:'held' }); await mc.use({ via:'held' });",expect:{block:'wheat',pos:crop} },
    readStep('tail'),
  ]);
  const ctx=await entered.promise;
  const { id,plan,done }=core.active;
  const after=core.events.seq;
  const attention=core.call('get_events',{ after,wait_s:3,wait_mode:'attention' });
  body.playerChat('Alex','血量多少？');
  assert.match(body.chatLines.at(-1),/血量 20\/20/);
  assert.equal(ctx.softYieldSignal.aborted,false);
  assert.equal((await core.call('get_events',{ after,wait_s:0,wait_mode:'attention' })).events.length,0);

  body.playerChat('Alex','先别弄这批，去整理一下箱子');
  const [query]=(await attention).events;
  assert.equal(query.type,'query');
  assert.equal(ctx.softYieldSignal.aborted,true);
  assert.equal((await first).state,'running','first sync window returns the query and stable attempt ID');
  assert.equal((await status(plan.id)).state,'running','the write has not settled yet');
  chatTime+=LIMITS.SAY_MIN_INTERVAL_MS;
  await core.call('say',{ text:'知道了。',reply_to:query.seq,request_id:'ack' });
  assert.equal(core.active.id,id);
  settle.resolve();
  const paused=await done;
  assert.equal(paused.plan_state,'owner_hold',JSON.stringify(paused));
  assert.equal(paused.effects,'confirmed');
  assert.equal(core.arbiter.lease,null);
  assert.equal(core.stopLatch.halted,false);
  assert.deepEqual(started,['mc.use']);
  assert.deepEqual(Object.keys((await status(plan.id)).confirmed_outputs),['first']);
  const old=await core.call('status',{ job_id:id });
  assert.equal((await status(plan.id)).job_id,id,'say alone cannot resume');
  const continuation=await resume('owner-continue',plan.id,1);
  assert.equal(continuation.plan_state,'completed');
  assert.notEqual(continuation.job_id,id);
  assert.deepEqual(await core.call('status',{ job_id:id }),old);
});

test('writes and host checks debit one shared plan budget across playbook, code and resumed attempts',async t=>{
  const initialWrites=LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS-1;
  const runner={ start(source,rpc,opts){
    const dispatch=source.dispatch ?? rpc;
    const done=Promise.resolve().then(async()=>{
      if (source.playbook) {
        for (let i=0;i<initialWrites;i++) await dispatch('mc.control',{});
        return ok({ status:'ok',kind:'blocks',count:0,candidates:[] });
      }
      if (source==='two-writes') {
        assert.equal(opts.maxWriteCalls,1);
        await dispatch('mc.control',{});
        await dispatch('mc.control',{});
      }
      return ok();
    });
    return { done,stop:()=>done };
  } };
  const { body,start,resume,revise,status }=await rig(t,{runner});
  let writes=0;
  body.execute=()=>{ writes++; return { status:'ok',effects:'confirmed' }; };
  const full=await start('bounded',[{id:'first',playbook:'survey'},{ ...readStep('second'),code:'two-writes' },readStep('tail')]);
  assert.equal(full.error.code,E.LIMIT_EXCEEDED);
  assert.equal(full.plan_state,'needs_attention');
  assert.equal(writes,LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS);
  assert.equal((await status(full.plan_id)).remaining_budget.writes,0);
  await revise('read-only-recovery',full.plan_id,1,[readStep('readOnly')]);
  assert.equal((await resume('same-budget',full.plan_id,2)).plan_state,'completed');
  const remaining=(await status(full.plan_id)).remaining_budget;
  assert.deepEqual([remaining.writes,remaining.reads],[0,LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS-1]);
});

test('plan wall clock includes paused time; custom source still uses the AST gate',async t=>{
  let now=10_000;
  t.mock.method(performance,'now',()=>now);
  const { start,resume,status }=await rig(t);
  const rejected=await start('ast-gate',[
    { ...readStep('unsafe'),code:"return (await import('node:fs'));" },
    readStep('tail'),
  ]);
  assert.equal(rejected.plan_state,'needs_attention');
  assert.equal(rejected.error.code,E.BAD_ARGUMENT);
  assert.match(rejected.error.message,/import/i);
  now+=LIMITS.RUN_SCRIPT_WALL_MS;
  await assert.rejects(resume('expired',rejected.plan_id,1),{code:E.TIMEOUT});
  assert.equal((await status(rejected.plan_id)).remaining_budget.wall_ms,0);
});

test('targeted plan stop leaves another lease and the StopLatch alone; global stop wakes and latches',async t=>{
  const { core,body,start,resume,status }=await rig(t);
  const paused=await start('parked',[readStep('dry',{ item:'diamond',min:1 }),readStep('tail')]);
  const entered=Promise.withResolvers(), never=Promise.withResolvers();
  body.execute=async(_id,_args,ctx)=>{
    entered.resolve();
    await Promise.race([never.promise,new Promise(resolve=>ctx.signal.addEventListener('abort',resolve,{once:true}))]);
    return { status:'stopped',effects:'confirmed',dispatch:'notSent' };
  };
  const live=start('other',[{ ...readStep('use'),code:"await mc.use({ via:'held' });" },readStep('end')]);
  await entered.promise;
  const { id,done }=core.active;
  const stop=await core.call('stop',{ plan_id:paused.plan_id });
  assert.equal(stop.state,'cancelled');
  assert.equal(core.active.id,id);
  assert.equal(core.stopLatch.halted,false);
  await assert.rejects(resume('closed',paused.plan_id,1),{code:E.BAD_ARGUMENT});
  const wait=core.call('get_events',{ after:core.events.seq,wait_s:3,wait_mode:'attention' });
  await core.call('stop');
  assert.equal((await wait).events[0].type,'stop');
  assert.equal(core.stopLatch.halted,true);
  const running=await live, ended=await done;
  assert.equal(running.job_id,ended.job_id);
  assert.equal((await status(ended.plan_id)).state,'cancelled');
});

test('stopping an active plan removes its tail, and a duplicate stop leaves the generation alone',async t=>{
  const { core,body,start,status }=await rig(t);
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  t.after(()=>release.resolve());
  body.execute=async()=>{ entered.resolve(); await release.promise; return { status:'ok',effects:'confirmed' }; };
  const other=await start('other-paused',[readStep('unmet',{item:'diamond',min:1}),readStep('still-queued')]);
  const live=start('active',[{ ...readStep('work'),code:"await mc.use({ via:'held' });" },readStep('discard-tail')]);
  await entered.promise;
  const { plan,done }=core.active;
  const stop=()=>core.call('stop',{plan_id:plan.id});
  const cancelled=await stop();
  assert.equal(cancelled.state,'stopping');
  const generation=core.stopLatch.stopGeneration;
  assert.deepEqual(await stop(),cancelled);
  assert.equal(core.stopLatch.stopGeneration,generation);
  release.resolve();
  await live; await done;
  assert.deepEqual((await status(plan.id)).remaining_tail,[]);
  assert.equal((await status(plan.id)).state,'cancelled');
  assert.equal((await status(other.plan_id)).state,'needs_attention');
  assert.equal(core.stopLatch.halted,false);
});

test('attention wait skips progress, low-tier reflex, local replies and evicted noise; completion crosses a one-row page',async t=>{
  const { core,body,start }=await rig(t,{eventLog:new EventLog({capacity:8})});
  const entered=Promise.withResolvers(), settle=Promise.withResolvers();
  t.after(()=>settle.resolve());
  body.execute=async()=>{ entered.resolve(); await settle.promise; return { status:'ok',effects:'confirmed' }; };
  const after=core.events.seq;
  let awake=false;
  const attention=core.call('get_events',{ after,wait_mode:'attention',wait_s:3,limit:1 }).then(page=>{ awake=true; return page; });
  const job=start('quiet-watch',[readStep('first'),{ ...readStep('second'),code:"await mc.use({ via:'held' });" }]);
  await entered.promise;
  assert.ok(core.events.rows.some(r=>r.event.type==='plan_progress'));
  body.playerChat('Alex','在吗？');
  core.events.append('reflex',{ tier:AUTONOMY_TIERS.BODY_MAINTENANCE });
  for (let i=0;i<15;i++) core.events.append('noise',{ i },{ noise:true });
  await turn();
  assert.equal(awake,false);
  const legacy=await core.call('get_events',{ after,wait_s:0,limit:8 });
  assert.equal(legacy.gap,true);
  settle.resolve();
  const final=await job, page=await attention;
  assert.equal(page.gap,false);
  assert.equal(page.events.length,1);
  assert.equal(page.events[0].type,'plan_finished');
  assert.equal(page.events[0].job_id,final.job_id);
  assert.equal(page.events[0].final_event_seq,final.final_event_seq);
});

test('a fatal refuge action wakes attention before physical settlement',async t=>{
  const { core,body }=await rig(t);
  const settle=Promise.withResolvers();
  t.after(()=>settle.resolve());
  body.execute=async()=>{ await settle.promise; return { status:'ok',effects:'confirmed',vitalOutcome:'escaped' }; };
  const wait=core.call('get_events',{ after:core.events.seq,wait_s:3,wait_mode:'attention' });
  const escape=core.runReflex({ id:'mc.move',args:{ to:pos(1),route:'safe' },hazard:'drowning',
    safeOnly:true,epoch:core.epoch,stopGeneration:core.stopLatch.stopGeneration,tier:AUTONOMY_TIERS.VITAL_ESCAPE });
  assert.equal((await wait).events[0]?.type,'vital_emergency');
  assert.equal(core.arbiter.lease.jobId,'reflex');
  settle.resolve(); await escape;
});

test('foreground metrics use executed book and inline steps, including failures, and measure local handoff',async t=>{
  const { core,start }=await rig(t);
  const book={ id:'go',playbook:'travel',params:{ to:pos(1),range:1 } };
  const first=await start('all-books',[book,{ ...book,id:'goAgain',params:{ to:pos(3),range:1 } }]);
  assert.equal(first.plan_state,'completed',JSON.stringify(first));
  const second=await start('failure-source',[
    { ...readStep('failed'),code:'await mc.control({ action:"forward",durationMs:1 }); throw Error("fixture failure");' },
    readStep('neverLaunched'),
  ]);
  assert.equal(second.plan_state,'needs_attention');
  const { smoothness:s,tokens_and_payload:p }=core.metricsSnapshot();
  assert.equal(p.script_source.inline_jobs,0,'pipeline envelopes are not inline source');
  assert.equal(p.script_source.pipeline_jobs,2);
  assert.deepEqual([s.foreground.playbook.steps,s.foreground.playbook.failed_steps], [2,0]);
  assert.deepEqual([s.foreground.inline.steps,s.foreground.inline.failed_steps], [1,1]);
  assert.ok(s.foreground.playbook.action_ms>0);
  assert.ok(s.foreground.inline.action_ms>0);
  assert.equal(s.phases.local_step_handoff_ms.calls,1);
  assert.equal(s.worker_starts.warm_reuses>=1,true);
  assert.equal(s.phases.cold_fork_to_ready_ms.calls,s.worker_starts.cold_forks);
});

test('seven tool MCP schema and the private HTTP path forward plan IDs and attention mode',async t=>{
  const body=new FakeBodyAdapter({ inventory:{ wheat_seeds:1 } });
  const core=new DaemonCore({ body,ambientChat:false }), secret='pipeline-test';
  const server=await new PrivateHttpServer({ core,secret,port:0 }).listen();
  const client=new DaemonClient({ port:server.port,secret }), bridge=new StdioMcpBridge({client});
  t.after(async()=>{ await bridge.close(); await server.close(); await core.close(); });
  let request=0;
  const rpc=(method,params)=>bridge.handle({ jsonrpc:'2.0',id:++request,method,params });
  await rpc('initialize',{protocolVersion:'2025-03-26'});
  await bridge.handle({ jsonrpc:'2.0',method:'notifications/initialized' });
  const tools=(await rpc('tools/list')).result.tools;
  assert.deepEqual(tools.map(t=>t.name),MCP_TOOL_NAMES);
  assert.ok(Buffer.byteLength(JSON.stringify(MCP_TOOLS))<=5120);
  assert.ok(tools.find(t=>t.name==='run_script').inputSchema.properties.pipeline);
  const call=async(name,args)=>{
    const { result }=await rpc('tools/call',{name,arguments:args});
    assert.equal(result.isError,undefined,JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };
  await call('connect',{profile:'local'});
  const after=core.events.seq;
  const started=await call('run_script',{ request_id:'bridge-start',pipeline:{op:'start',steps:[readStep('seeds')] } });
  assert.equal(started.plan_state,'completed');
  const plan=await call('status',{ plan_id:started.plan_id });
  assert.equal(plan.confirmed_outputs.seeds.item,'wheat_seeds');
  const waited=await call('get_events',{ after,wait_s:0,wait_mode:'attention' });
  assert.deepEqual(waited.events.map(e=>e.type),['plan_finished']);
  assert.equal((await call('stop',{ plan_id:started.plan_id })).state,'completed');
  const paused=await call('run_script',{ request_id:'bridge-stop',pipeline:{ op:'start',steps:[readStep('unmet',{item:'diamond',min:1})] } });
  const post=client.post.bind(client);
  let stops=0;
  client.post=async(path,data,signal)=>{
    const value=await post(path,data,signal);
    if (data.name==='stop' && ++stops===1) {
      await post('/detach',{});
      throw Object.assign(new Error('Lost scoped stop reply.'),{code:E.NOT_CONNECTED});
    }
    return value;
  };
  assert.equal((await call('stop',{plan_id:paused.plan_id})).state,'cancelled');
  assert.equal(stops,2,'Bridge retries plan-scoped stop only on the same Daemon');
  assert.equal(core.stopLatch.halted,false);
});
