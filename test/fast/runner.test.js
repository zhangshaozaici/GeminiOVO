import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { on } from 'node:events';
import { parse as acornParse } from 'acorn';
import { mkdtempSync, mkdirSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ScriptRunner,ChildProcessEngine } from '../../dist/runner/index.js';
import { BUILTIN_PLAYBOOK_IDS, compileSingleFileEsm, loadPlaybookRuntime, getPlaybookCacheStats } from '../../dist/runner/playbook-loader.js';
import { LIMITS, PLAYBOOK_IDS, SCRIPT_CAPABILITIES, ContractError, ERROR_CODES as E } from '../../dist/contracts/index.js';
import * as contracts from '../../dist/contracts/index.js';
import { createMutationRecord } from '../../dist/body/action-txn.js';

function launch(t,code,dispatch=()=>({}),options={}) {
  const runner=new ScriptRunner({ wallMs:4000,overrideDir:null,...options });
  const handle=runner.start(code,dispatch);
  t.after(async ()=>{ await handle.stop(); await runner.close(); });
  return handle;
}

test('classifyReceipt keeps physical certainty separate from suspension, rejection and known partials', ()=>{
  const classify=contracts.classifyReceipt;
  assert.equal(typeof classify,'function');
  assert.deepEqual(classify({ reason:'paused_by_reflex',dispatch:'notSent',effects:'partial' }),{
    outcome:'paused_by_reflex',isUnknown:false,isPartial:true,isNotSent:true,isRejected:false,isReflexPause:true,canContinue:true,
  });
  for (const receipt of [{ effects:'unknown' },{ dispatch:'inDoubt' },{ cursorUnknown:true },{ fenced:true },
    { dispatch:'sent',confirmed:false },{ dispatch:'sent',status:'unconfirmed' },
    { dispatch:'notSent',hasPendingMutation:true },{ dispatch:'notSent',fencedCells:[{}] }]) {
    assert.equal(classify({ ...receipt,reason:'paused_by_reflex' }).outcome,'unknown');
  }
  assert.equal(classify({ status:'rejected',dispatch:'sent',confirmed:false }).outcome,'rejected');
  assert.equal(classify({ dispatch:'sent',effects:'confirmed',confirmed:false }).canContinue,true);
  assert.equal(classify({ dispatch:'notSent',confirmed:false }).outcome,'not_sent');
  assert.equal(classify({ dispatch:'sent',effects:'partial' }).outcome,'partial');
  assert.equal(classify({ dispatch:'sent',effects:'partial',status:'unconfirmed',confirmed:false }).outcome,'partial');
  assert.equal(classify({ reason:'paused_by_reflex',dispatch:'sent',hasPendingMutation:false }).isReflexPause,true);
});

test('the sandbox classifies the same dry and pending receipts as the host',async t=>{
  const h=launch(t,{includePlaybooks:true,code:`
    const dry = { reason:'paused_by_reflex',dispatch:'sent',hasPendingMutation:false };
    return [lib.helpers.classifyReceipt(dry),lib.helpers.classifyReceipt({...dry,hasPendingMutation:true})];
  `});
  const r=await h.done;
  assert.equal(r.state,'ok',JSON.stringify(r.error));
  assert.deepEqual(r.returned.map(p=>p.outcome),['paused_by_reflex','unknown']);
});

test('tactical frames reach preload and live playbook context before RPC delivery and reset on reuse', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ovo-tactical-'));
  const runner=new ScriptRunner({ overrideDir:dir });
  t.after(async()=>{
    await runner.close();
    for (const file of ['survey.js','helpers.js']) unlinkSync(join(dir,file));
    rmdirSync(dir);
  });
  writeFileSync(join(dir,'helpers.js'),`
    const preloadRev = globalThis.__GET_TACTICAL().rev;
    export const createHelpers = () => ({ preloadRev });
  `);
  writeFileSync(join(dir,'survey.js'),`
    export async function run(_params,ctx) {
      const frames=[ctx.helpers.preloadRev,ctx.tactical.rev];
      const first=await ctx.mc.observe({what:'state'});
      frames.push(ctx.tactical.rev);
      await ctx.mc.observe({what:'state'});
      frames.push(lib.tactical().rev);
      try { await ctx.mc.observe({what:'state'}); } catch {}
      frames.push(lib.tactical().rev);
      return { first,frames,scope:ctx.tactical.dimension,
        frozen:Object.isFrozen(ctx.tactical.pose),hidden:!Object.keys(globalThis).includes('__GET_TACTICAL'),
        protocolKeys:Object.keys(globalThis.__PROTOCOL),
        classifications:[{dispatch:'notSent'},{dispatch:'sent',confirmed:false},{dispatch:'sent',effects:'partial'}]
          .map(globalThis.__PROTOCOL.classifyReceipt) };
    }
  `);
  const make=(rev,dimension='overworld')=>({ epoch:7,dimension,rev,pose:{ x:0 } });
  let tactical=make(2),calls=0;
  const first=runner.start({ playbook:'survey',getTactical:()=>tactical },()=>{
    tactical=[make(3),make(1),make(0,'the_nether')][calls++];
    if (calls===3) throw new ContractError(E.BAD_ARGUMENT,'example');
    return { raw:true };
  });
  const receipt=await first.done;
  assert.deepEqual(receipt.returned,{
    first:{ raw:true },frames:[2,2,3,3,0],scope:'the_nether',frozen:true,hidden:true,protocolKeys:['classifyReceipt'],
    classifications:[{dispatch:'notSent'},{dispatch:'sent',confirmed:false},{dispatch:'sent',effects:'partial'}]
      .map(contracts.classifyReceipt),
  });
  await runner.waitForHandoff();
  const second=runner.start('return globalThis.__GET_TACTICAL();');
  assert.equal(second.pid,first.pid);
  assert.equal((await second.done).returned,null);
});

test('runner publishes done before quiescence while local handoff waits for the clean slot', async t=>{
  let receive,released=false;
  const exited=Promise.withResolvers();
  const runner=new ScriptRunner({ overrideDir:null,engine:{ start(rx) {
    receive=rx;
    return { exited:exited.promise,send(){},release(){ released=true; exited.resolve({}); },kill(){ exited.resolve({}); } };
  } } });
  const run=runner.start('return 1;');
  let done=false;
  void run.done.then(()=>{ done=true; });
  receive({ type:'done',ok:true,text:'1',length:1 });
  await new Promise(setImmediate);
  assert.equal(done,true);
  assert.equal(released,false);
  const handoff=runner.waitForHandoff();
  assert.ok(handoff instanceof Promise);
  receive({ type:'quiesced',ok:true,tainted:false,pendingRpc:0,rssBytes:1024 });
  await handoff;
  assert.equal(released,true);
});

function workerEntryChild(t, preload) {
  const execArgv=['--permission','--experimental-shadow-realm'];
  if (preload) execArgv.push('--import','data:text/javascript,'+encodeURIComponent(preload));
  const child=fork(new URL('../../dist/runner/worker-entry.js',import.meta.url),[],{
    execArgv,env:{},windowsHide:true,stdio:['ignore','ignore','inherit','ipc'],
  });
  const closed=new Promise(resolve=>child.once('close',(code,signal)=>resolve([code,signal])));
  const frames=on(child,'message',{ close:['close'],signal:t.signal });
  t.after(async()=>{
    if (child.exitCode===null && child.signalCode===null) child.kill();
    await closed;
  });
  const next=async()=> (await frames.next()).value?.[0];
  const start=code=>child.send({ type:'start',code,ids:['mc.observe'],stdoutLimit:0,maxCalls:1 });
  return { child,closed,next,start };
}

test('an idle worker-entry exits on unhandled rejection or uncaught exception', { timeout:4000 }, async t=>{
  for (const fault of ['unhandledRejection','uncaughtException']) await t.test(fault,async t=>{
    const { child,closed,next }=workerEntryChild(t,`
      process.on('message', ({ type, fault }) => {
        if (type !== 'test-fault') return;
        const err = new Error('idle fixture fault');
        if (fault === 'unhandledRejection') Promise.reject(err);
        else queueMicrotask(() => { throw err; });
        setImmediate(() => process.send({ type:'survived-fault' }));
      });
    `);
    assert.deepEqual(await next(),{ type:'ready' });
    child.send({ type:'test-fault',fault });
    assert.equal(await next(),undefined,'idle worker must exit before the next turn');
    assert.deepEqual(await closed,[1,null]);
  });
});

test('an already tainted worker replies quiesced immediately and rejects another start', { timeout:4000 }, async t=>{
  const { child,closed,next,start }=workerEntryChild(t,`
    const send = process.send.bind(process);
    process.send = frame => {
      const sent = send(frame);
      if (frame.type === 'done') setImmediate(() => send({ type:'after-done' }));
      return sent;
    };
  `);
  assert.deepEqual(await next(),{ type:'ready' });
  start('Promise.reject(new Error("test rejection")); await mc.observe({}); return 42;');
  const call=await next();
  assert.equal(call.type,'call');
  child.send({ type:'reply',n:call.n,value:{} });
  const receipt=await next();
  assert.equal(receipt.type,'done');
  assert.equal(receipt.ok,true);
  assert.equal(receipt.text,'42');
  const { rssBytes,...frame }=await next();
  assert.deepEqual(frame,{ type:'quiesced',ok:false,pendingRpc:0,tainted:true });
  assert.ok(rssBytes>0);
  assert.deepEqual(await next(),{ type:'after-done' });
  start('return 43;');
  assert.equal(await next(),undefined,'tainted worker must not run a subsequent job');
  assert.deepEqual(await closed,[1,null]);
});

test('worker-entry rejects a new start while an earlier job still has an RPC pending', { timeout:4000 }, async t=>{
  const { closed,next,start }=workerEntryChild(t);
  assert.deepEqual(await next(),{ type:'ready' });
  start('mc.observe({}); return 1;');
  assert.equal((await next()).type,'call');
  assert.equal((await next()).type,'done');
  const { rssBytes,...frame }=await next();
  assert.deepEqual(frame,{ type:'quiesced',ok:false,pendingRpc:1,tainted:false });
  assert.ok(rssBytes>0);
  start('return 2;');
  assert.equal(await next(),undefined,'outstanding RPCs must prevent reuse');
  assert.deepEqual(await closed,[1,null]);
});

test('one disposable native child, JSON-only realm globals and whitelist',async t=>{
  const handle=launch(t,`
    return { globals:[typeof process,typeof require,typeof fetch,typeof fs,typeof net,typeof bot,typeof world,typeof ShadowRealm],
      keys:Object.keys(mc),state:await mc.observe({what:'state'}) };`,()=>({ data:'ok' }));
  assert.notEqual(handle.pid,process.pid);
  const r=await handle.done; assert.equal(r.state,'ok',JSON.stringify(r));
  assert.deepEqual(r.returned.globals,Array(8).fill('undefined'));
  assert.equal(r.returned.state.data,'ok'); assert.ok(!r.returned.keys.includes('cheat'));
});
test('parallel observe RPCs do overlap, physical RPCs never overlap',async t=>{
  let reads=0,writes=0,peakRead=0,peakWrite=0;
  const handle=launch(t,`
    await Promise.all([mc.observe({what:'state'}),mc.observe({what:'scan'})]);
    return await Promise.all([mc.dig({pos:{x:1,y:64,z:0}}),mc.dig({pos:{x:2,y:64,z:0}})]);`,
    async id=>{
      if (id==='mc.observe') { peakRead=Math.max(peakRead,++reads); await delay(12); reads--; }
      else { peakWrite=Math.max(peakWrite,++writes); await delay(8); writes--; }
      return { effects:'confirmed' };
    });
  const r=await handle.done; assert.equal(r.state,'ok',JSON.stringify(r)); assert.equal(peakRead,2); assert.equal(peakWrite,1);
  assert.equal(r.api_calls,4); assert.match(r.stderr,/mc\.dig/);
});
test('frozen callable leaves match SCRIPT_CAPABILITIES and read RPCs overlap in a real disposable realm',async t=>{
  let reads=0,peak=0;
  const r=await launch(t,`
    const names=Object.keys(mc).flatMap(k=>typeof mc[k]==='function'?[k]:Object.keys(mc[k]).map(m=>k+'.'+m));
    const frozen=Object.isFrozen(mc) && Object.values(mc).every(v=>Object.isFrozen(v));
    await Promise.all([mc.find({kind:'recipes',name:'stick'}),mc.observe({what:'state'})]);
    return {names,frozen};`,async()=>{peak=Math.max(peak,++reads);await delay(20);reads--;return {};}).done;
  assert.equal(r.state,'ok',JSON.stringify(r.error));
  assert.equal(r.returned.names.length,SCRIPT_CAPABILITIES.length);
  assert.deepEqual([...r.returned.names].sort(),SCRIPT_CAPABILITIES.map(c=>c.id.slice(3)).sort());
  for (const prim of ['observe','find','wait','look','control','move','equip','use','dig','attack','drop','window','say']) {
    assert.ok(r.returned.names.includes(prim));
  }
  assert.equal(r.returned.frozen,true);assert.equal(peak,2);
});
test('restricted program cannot load modules or compile new source; plain text remains data',async t=>{
  const denied=await launch(t,"return await import('node:path')").done;
  assert.equal(denied.state,'error');
  const plain=await launch(t,"return ['import',typeof eval,typeof Function,typeof (async()=>{}).constructor]").done;
  assert.deepEqual(plain.returned,['import','undefined','undefined','undefined']);
});
test('uncaught RPC errors keep the exact host code and effect certainty',async t=>{
  const r=await launch(t,"return await mc.use({via:'block',aim:{pos:{x:0,y:64,z:0}},want:{block:'oak_planks'}})",()=>{
    throw new ContractError(E.UNCONFIRMED_EFFECT,'No server packet.',{details:{effects:'unknown'}});
  }).done;
  assert.equal(r.error.code,'UNCONFIRMED_EFFECT'); assert.equal(r.effects,'unknown');
  assert.match(r.stderr,/No server packet/);
});
test('the budget-exceeding call is fatal even if script catches it',async t=>{
  let calls=0;
  const max=LIMITS.RUN_SCRIPT_MAX_API_CALLS;
  const r=await launch(t,`for(let i=0;i<${max + 1};i++){try{await mc.observe({what:"state"})}catch{}}`,()=>++calls).done;
  assert.equal(r.error?.code,'LIMIT_EXCEEDED',JSON.stringify(r)); assert.equal(r.api_calls,max); assert.equal(calls,max);
});
test('parent remains responsive and reaps a synchronous runaway on stop and deadline',async t=>{
  const started=Promise.withResolvers();
  const h=launch(t,'await mc.observe({what:"state"}); while(true) {}',()=>{ started.resolve(); return {}; });
  await Promise.race([started.promise,h.done.then(r=>{throw new Error(JSON.stringify(r));})]);
  await delay(15); assert.equal((await h.stop()).state,'stopped');
  const r=await launch(t,'while(true){}',()=>{}, {wallMs:250}).done;
  assert.equal(r.error.code,'TIMEOUT'); assert.ok(r.elapsed_ms<3000);
});
test('bounded output, omitted counts, and parent-owned ledger retain caught physical failures',async t=>{
  const r=await launch(t,`
    console.log('X'.repeat(7000)); console.log('last');
    for(let i=0;i<7;i++){await mc.window({action:'craft',item:'item_'+i,count:1});}
    try{await mc.attack({target:'zombie'});}catch{}
    return 'a'.repeat(40000);`,async id=>{
      if(id==='mc.attack') throw new ContractError(E.NO_PATH,'target unreachable');
      return { effects:'confirmed',obtained:1,log:'z'.repeat(4300) };
    },{stderrMaxChars:350}).done;
  assert.equal(r.state,'ok',JSON.stringify(r.error)); assert.equal(r.effects,'partial');
  assert.equal(r.stdout.length,LIMITS.STDOUT_MAX_CHARS); assert.ok(r.truncated.stdout_chars>1000);
  assert.equal(r.truncated.stdout_lines,1); assert.ok(r.stderr.length<=350);
  assert.ok(r.truncated.stderr_records>0); assert.match(r.stderr,/NO_PATH/);
  for (const line of r.stderr.split('\n')) JSON.parse(line);
  assert.ok(r.returned.length<=LIMITS.RETURNED_MAX_CHARS);
  assert.ok(JSON.stringify(r.returned).length<=LIMITS.RETURNED_MAX_CHARS);
  assert.match(r.returned,/chars omitted/);
  assert.ok(r.truncated.returned_chars>0);
});

test('compact pipeline: clean reads, one success, coalesced caught failures with coordinates',async t=>{
  const r=await launch(t,`
    await mc.observe({what:'state'});
    for(let x=0;x<4;x++) try{await mc.dig({pos:{x,y:64,z:2}})}catch{}
    await mc.window({action:'craft',item:'oak_planks',count:1});
    try{await mc.dig({pos:{x:9,y:64,z:2}})}catch{}`,id=>{
    if (id==='mc.dig') throw new ContractError(E.TIMEOUT,'No block update.',{hint:'Inspect the cell.',details:{effects:'unknown'}});
    return {effects:'confirmed',obtained:2,log:'z'.repeat(4300),stations:[{unused:true}]};
  }).done;
  const rows=r.stderr.split('\n').map(JSON.parse);
  assert.equal(rows.length,3);
  assert.deepEqual([rows[0].count,rows[0].firstPos,rows[0].lastPos,rows[0].hint,rows[0].effects],
    [4,{x:0,y:64,z:2},{x:3,y:64,z:2},'Inspect the cell.','unknown']);
  assert.deepEqual(rows[1],{id:'mc.window',action:'craft',item:'oak_planks',count:1,obtained:2,effects:'confirmed'});
  assert.equal(rows[2].count,undefined); assert.equal(r.effects,'unknown'); assert.equal(r.truncated.stderr_chars,0);
  assert.ok(r.phases.fork_to_ready_ms>0 && r.phases.first_rpc_ms>0);
  assert.equal(r.phases.action_gaps_ms.length,6); assert.doesNotMatch(JSON.stringify(r),/first_rpc_ms/);
});

test('a write interrupted before its reply stays unknown; streamed stdout survives stop',async t=>{
  const began=Promise.withResolvers(), work=Promise.withResolvers();
  const h=launch(t,"console.log('before');await mc.dig({pos:{x:1,y:64,z:2}})",()=>{began.resolve();return work.promise;});
  await began.promise; const r=await h.stop(); work.resolve({effects:'confirmed'});
  assert.equal(r.stdout,'before'); assert.equal(r.effects,'unknown');
  assert.deepEqual(JSON.parse(r.stderr.split('\n').at(-1)),{id:'mc.dig',args:{pos:{x:1,y:64,z:2}},status:'interrupted',effects:'unknown'});
});

test('tracked pose-only and settled writes can stop cleanly; pending writes and active fences cannot',async t=>{
  for (const [state,expected] of [['dry','confirmed'],['confirmed','confirmed'],['pending','unknown'],['fenced','unknown']]) {
    await t.test(state,async t=>{
      const began=Promise.withResolvers(), work=Promise.withResolvers(), record=createMutationRecord();
      const h=launch(t,'await mc.move({to:{x:3,y:64,z:0}})',(_id,_args,op)=>{
        op.mutationRecord=record;
        record.markInput();
        record.recordObservedPose({x:1,y:64,z:0});
        if (state==='pending' || state==='confirmed') {
          const mutation=record.beginMutation({kind:'block',cellKey:'2,64,0'});
          if (state==='confirmed') record.confirmMutation(mutation);
        }
        op.hasActiveWriteFence=()=>state==='fenced';
        began.resolve();
        return work.promise;
      });
      await began.promise;
      const r=await h.stop();
      work.resolve({ effects:'confirmed' });
      assert.equal(r.effects,expected);
      assert.equal(Boolean(r.progress?.unconfirmed_count),expected==='unknown');
    });
  }
});

test('only an unresolved write_fence stops later writes in the same script',async t=>{
  const dry={status:'blocked',reason:'write_fence',dispatch:'notSent',effects:'confirmed'};
  const success={status:'ok',dispatch:'sent',broken:true,effects:'confirmed'};
  for (const [name,receipt] of [
    ['dry',dry],
    ['pending mutation',dry],
    ['in doubt',{...dry,dispatch:'inDoubt'}],
    ['unknown effects',{...dry,effects:'unknown'}],
  ]) {
    await t.test(name,async t=>{
      const calls=[];
      const r=await launch(t,`
        const first=await mc.dig({pos:{x:1,y:64,z:0}});
        try {
          return [first,await mc.dig({pos:{x:2,y:64,z:0}})];
        } catch (err) {
          return [first,err.code];
        }
      `,(_id,{pos},op)=>{
        calls.push(pos.x);
        if (pos.x===2) return success;
        const record=op.mutationRecord=createMutationRecord();
        if (name==='pending mutation') record.beginMutation({kind:'block',cellKey:'1,64,0'});
        op.hasActiveWriteFence=()=>false;
        return receipt;
      }).done;
      const canWrite=name==='dry';
      const effects=canWrite?'confirmed':'unknown';
      assert.equal(r.state,'ok',JSON.stringify(r.error));
      assert.deepEqual(calls,canWrite?[1,2]:[1]);
      assert.deepEqual(r.returned,[{...receipt,effects},canWrite?success:E.UNCONFIRMED_EFFECT]);
      assert.equal(r.effects,effects);
    });
  }
});

test('pending ammo fences further writes, but uncredited melee does not count as a confirmed hit',async t=>{
  const calls=[];
  const r=await launch(t,`
    await mc.attack({target:'zombie'});
    await mc.attack({target:'skeleton'});
    try { await mc.look({to:{x:1,y:64,z:3}}); } catch {}
    return await mc.observe({what:'state'});
  `,(id,args,op)=>{
    calls.push(id);
    if (id==='mc.observe') return { health:20 };
    op.mutationRecord=createMutationRecord();
    op.mutationRecord.markInput();
    if (args.target==='skeleton') op.mutationRecord.beginMutation({kind:'ammo'});
    return { hits:1,confirmedHits:0,killed:false,killCredit:null,effects:'confirmed' };
  }).done;
  assert.deepEqual(calls,['mc.attack','mc.attack','mc.observe']);
  assert.equal(r.effects,'unknown');
  assert.equal(r.progress.confirmed?.hits,undefined);
  assert.deepEqual(r.returned,{health:20});
});

test('real worker sends stdout only once and returns valid bounded structured previews',async t=>{
  const engine=new ChildProcessEngine(), frames=[];
  t.after(()=>engine.close());
  const spy={start(receive){return engine.start(frame=>{frames.push(frame);receive(frame);});},close(){return engine.close();}};
  const r=await launch(t,`
    console.log("trace");
    const large=Array.from({length:200},(_,i)=>({i,text:'"\\\\'.repeat(2000)}));
    return {large,keys:Object.fromEntries(large.map(o=>['k'+o.i,o.i]))};`,undefined,{engine:spy}).done;
  const done=frames.find(f=>f.type==='done');
  assert.equal(done.ok,true); assert.equal(Object.hasOwn(done,'logs'),false);
  assert.equal(frames.filter(f=>f.type==='stdout').map(f=>f.text).join(''),'trace');
  assert.equal(done.isJson,true); assert.equal(done.abbreviated,true);
  assert.ok(done.text.length<=LIMITS.RETURNED_MAX_CHARS); assert.deepEqual(JSON.parse(done.text),r.returned);
  assert.deepEqual(r.returned.large.filter(v=>typeof v==='object').map(v=>v.i),[0,1,2,197,198,199]);
  assert.equal(r.returned.large[3],'... (+194 items omitted)');
  assert.match(r.returned.large[0].text,/chars omitted/);
  assert.equal(r.truncated.returned_chars,done.length-done.text.length);
  const obj=await launch(t,"return Object.fromEntries(Array.from({length:4000},(_,i)=>['k'+i,i]))").done;
  assert.equal(obj.returned.k0,0); assert.equal(obj.returned.k3999,3999);
  assert.equal(obj.returned.__omitted__,'+3994 keys omitted');
});

test('optional prewarm and worker pooling reuse clean workers with fresh ShadowRealm and reap cleanly on close',async t=>{
  const cold=new ChildProcessEngine(); assert.equal(cold.spare,null); await cold.close();
  const engine=new ChildProcessEngine({prewarm:true}), runner=new ScriptRunner({engine,overrideDir:null});
  t.after(()=>runner.close());
  const first=engine.spare; assert.ok(await first.readyPromise>0); assert.equal(engine.spare,first);
  const a=runner.start('globalThis.marker=42;return 1',()=>{}); assert.equal(a.pid,first.pid);
  assert.equal(engine.spare,null);
  const resA=await a.done;
  await runner.waitForHandoff();
  assert.equal(resA.returned,1);
  assert.equal(engine.spare,first);
  const b=runner.start('return typeof marker',()=>{}); assert.equal(b.pid,first.pid);
  assert.equal(engine.spare,null);
  const resB=await b.done;
  await runner.waitForHandoff();
  assert.equal(resB.returned,'undefined');
  assert.equal(resB.phases.fork_to_ready_ms,0);
  assert.equal(engine.spare,first);
  await runner.close();
  assert.equal((await first.exited).signal,'SIGKILL'); assert.equal(engine.spare,null);
});

test('cold fork to ready and first RPC measured on fresh children',async t=>{
  const runner=new ScriptRunner({engine:new ChildProcessEngine({maxJobsPerWorker:1}),overrideDir:null}), ready=[], rpc=[]; t.after(()=>runner.close());
  for (let n=0;n<20;n++) {
    const r=await runner.start('await mc.observe({what:"state"})',()=>({})).done;
    assert.equal(r.state,'ok'); assert.equal(r.stderr,'');
    assert.ok(r.phases.fork_to_ready_ms>0 && !r.phases.worker_reused);
    assert.ok(r.phases.first_rpc_ms>=r.phases.fork_to_ready_ms);
    ready.push(r.phases.fork_to_ready_ms); rpc.push(r.phases.first_rpc_ms);
  }
  for (const [phase,samples] of Object.entries({fork_to_ready_ms:ready,first_rpc_ms:rpc})) {
    samples.sort((a,b)=>a-b); t.diagnostic(phase+' (n=20) p50='+samples[9].toFixed(1)+' p95='+samples[18].toFixed(1));
  }
});

test('successes aggregate concisely, failures cluster by (capability, code), and critical V5 facts survive truncation',async t=>{
  const r=await launch(t,`
    await mc.window({action:'craft',item:'iron_ingot',count:4});
    for(let x=0;x<5;x++) await mc.dig({pos:{x,y:64,z:0}});
    await mc.attack({target:'zombie'});
    for(let x=0;x<3;x++) try{await mc.use({via:'block',aim:{pos:{x,y:64,z:1}},want:{block:'cobblestone'}});}catch{}
    for(let i=0;i<6;i++) await mc.window({action:'craft',item:'item_'+i,count:1});
    return { ['k'.repeat(35000)]: 1, extra: 'ok' };`,
    async (id,args)=>{
      if (id==='mc.window' && args.item==='iron_ingot') return { crafted:4, confirmed:4, effects:'confirmed' };
      if (id==='mc.dig') return { broken:true, obtained:1, effects:'confirmed' };
      if (id==='mc.attack') return { hits:3, confirmedHits:3, confirmed:3, effects:'confirmed' };
      if (id==='mc.use') throw new ContractError(E.NO_PATH,'Blocked at ('+args.aim.pos.x+','+args.aim.pos.y+','+args.aim.pos.z+')',{details:{effects:'unknown',pos:args.aim.pos}});
      return { obtained:2, placed:1, effects:'confirmed' };
    },{stderrMaxChars:550}).done;
  assert.equal(r.state,'ok',JSON.stringify(r.error));
  assert.ok(r.stderr.length<=550);
  const rows=r.stderr.split('\n').map(JSON.parse);
  // Critical V5 facts preserved: omitted progress summary, clustered (mc.use, NO_PATH) x3, and tail record!
  assert.match(r.stderr,/NO_PATH/);
  const useRow=rows.find(row=>row.id==='mc.use');
  assert.equal(useRow.count,3);
  assert.deepEqual(useRow.firstPos,{x:0,y:64,z:1});
  assert.deepEqual(useRow.lastPos,{x:2,y:64,z:1});
  assert.equal(rows[0].omitted>0,true);
  assert.equal(rows[0].confirmedProgress.crafted,4);
  assert.equal(rows[0].confirmedProgress.broken,5);
  assert.equal(rows[0].confirmedProgress.hits,3);
  assert.equal(rows[0].confirmedProgress.confirmed,7);
  const tailRows=rows.filter(row=>row.id==='mc.window');
  const tailObtained=tailRows.reduce((s,row)=>s+(row.obtained??0),0);
  const tailPlaced=tailRows.reduce((s,row)=>s+(row.placed??0),0);
  assert.equal(rows[0].confirmedProgress.obtained+tailObtained,17);
  assert.equal(rows[0].confirmedProgress.placed+tailPlaced,6);
  assert.equal(rows.at(-1).item,'item_5'); // tail preserved
  // Oversized key object returned valid structured JSON with omitted key count, never chopped mid-string!
  assert.equal(r.returned.__omitted__,'+2 keys omitted');

  // Even under extreme truncation pressure, evicted unconfirmed/progress facts survive in the rollup.
  const tight=await launch(t,`
    await mc.window({action:'craft',item:'iron_ingot',count:2});
    await mc.use({via:'block',aim:{pos:{x:7,y:64,z:7}}});
    for(let i=0;i<5;i++) await mc.window({action:'craft',item:'item_'+i,count:1});`,
    async (id,args)=>args.item==='iron_ingot'
      ? {crafted:2,confirmed:2,effects:'confirmed'}
      : id==='mc.use'
        ? {effects:'unknown',unconfirmed:args.aim.pos}
        : {obtained:1,effects:'confirmed'},
    {stderrMaxChars:240}).done;
  assert.ok(tight.stderr.length<=240);
  const tightRows=tight.stderr.split('\n').map(JSON.parse);
  assert.equal(tightRows[0].omitted>0,true);
  assert.equal(tightRows[0].confirmedProgress.crafted,2);
  assert.equal(tightRows[0].confirmedProgress.confirmed,2);
  assert.equal(tightRows[0].effects,'unknown');
  assert.deepEqual(tightRows[0].unconfirmed,[{x:7,y:64,z:7}]);
  assert.equal(tightRows.at(-1).item,'item_4');
});

test('ScriptRunner draining ignores post-done calls and suppresses reply frames', async () => {
  const sent = [];
  let receive;
  const exited = Promise.withResolvers();
  const fakeEngine = {
    start(rx) {
      receive = rx;
      return {
        pid: 99999,
        forkToReadyMs: 1,
        exited: exited.promise,
        send(frame) { sent.push(frame); },
        kill() { exited.resolve({ code: 0, signal: 'SIGKILL' }); },
      };
    },
  };
  let dispatches = 0;
  const inflight = Promise.withResolvers();
  const runner = new ScriptRunner({ engine: fakeEngine, wallMs: 4000, overrideDir: null });
  const handle = runner.start('return 1', async (id) => {
    dispatches++;
    return inflight.promise;
  });
  receive({ type: 'call', n: 1, id: 'mc.dig', args: { pos: { x: 1, y: 64, z: 0 } } });
  await delay(10);
  receive({ type: 'done', ok: true, text: '1', length: 1, logChars: 0, omittedLines: 0 });
  // Forged/late call while draining must not dispatch or increment api_calls.
  receive({ type: 'call', n: 2, id: 'mc.observe', args: { what: 'state' } });
  inflight.resolve({ effects: 'confirmed', broken: true });
  await delay(10);
  assert.equal(dispatches, 1);
  assert.equal(sent.filter((f) => f.type === 'reply').length, 0);
  const res = await handle.done;
  assert.equal(res.state, 'ok');
  assert.equal(res.api_calls, 1);
  assert.match(res.stderr, /mc\.dig/);
});

test('worker-entry allows import property/method names while rejecting real imports and handles non-JSON values', async (t) => {
  const allowed = await launch(t, `
    const obj = { import: 10, async importMethod() { return 1; } };
    const { import: x } = { import: 20 };
    const m = { import() { return 5; } };
    class Box {
      import = 7;
      static import() { return 8; }
    }
    const b = new Box();
    const re = /import\\('fs'\\)/.test("import('fs')");
    const div = 10 / 2;
    const tpl = \`import('node:fs')\`;
    // import('node:fs')
    return { a: obj.import, b: obj?.import, x, m: m.import(), c: b.import, d: Box.import(), re, div, tpl };
  `).done;
  assert.equal(allowed.state, 'ok', JSON.stringify(allowed.error));
  assert.deepEqual(allowed.returned, {
    a: 10, b: 10, x: 20, m: 5, c: 7, d: 8, re: true, div: 5, tpl: "import('node:fs')",
  });

  for (const snippet of [
    "return await import('node:path');",
    "return await import/*comment*/('node:path');",
    "return import.meta;",
    "const o = { a: import('node:path') }; return o;",
    "class C { x = import('node:path'); } return new C();",
    "class C { static { import('node:path'); } } return 1;",
    "return `${import('node:path')}`;",
    "return 1 / 2 / import('node:path') / 2;",
  ]) {
    const denied = await launch(t, snippet).done;
    assert.equal(denied.state, 'error', `Expected rejection for: ${snippet}`);
  }

  for (const snippet of [
    'return () => {};',
    "return Symbol('s');",
    'return { toJSON() { return undefined; } };',
  ]) {
    const nonJson = await launch(t, snippet).done;
    assert.equal(nonJson.state, 'ok', JSON.stringify(nonJson.error));
    assert.equal(nonJson.returned, null);
  }

  const logRes = await launch(t, `
    const cyc = {}; cyc.self = cyc;
    console.log(123n, cyc, Symbol('sym'), undefined);
    return true;
  `).done;
  assert.equal(logRes.state, 'ok', JSON.stringify(logRes.error));
  assert.match(logRes.stdout, /123/);
  assert.match(logRes.stdout, /Symbol\(sym\)/);
  assert.match(logRes.stdout, /undefined/);

  const engine = new ChildProcessEngine(), frames = [];
  t.after(() => engine.close());
  const spy = { start(receive) { return engine.start((f) => { frames.push(f); receive(f); }); }, close() { return engine.close(); } };
  const escaped = await launch(t, "return '\\\\\"'.repeat(12000);", undefined, { engine: spy }).done;
  assert.equal(escaped.state, 'ok', JSON.stringify(escaped.error));
  const doneFrame = frames.find((f) => f.type === 'done');
  assert.ok(doneFrame.text.length <= LIMITS.RETURNED_MAX_CHARS);
  assert.ok(JSON.stringify(escaped.returned).length <= LIMITS.RETURNED_MAX_CHARS);
  assert.ok(escaped.truncated.returned_chars > 0);
});

test('compactEligible is non-enumerable true only for clean confirmed runs and false on caught BAD_ARGUMENT read RPCs, non-confirmed or diagnostic writes, or truncation', async (t) => {
  const clean = await launch(t, `
    console.log('ok');
    await mc.observe({ what: 'state' });
    await mc.window({ action: 'craft', item: 'iron_ingot', count: 1 });
    await mc.dig({ pos: { x: 0, y: 64, z: 0 } });
    return { ok: true };`,
    async (id) => id === 'mc.observe'
      ? { health: 20, effects: [] }
      : id === 'mc.window'
        ? { action: 'craft', crafted: 1, partial: false, effects: 'confirmed' }
        : { effects: 'confirmed', obtained: 1 }).done;
  assert.equal(clean.state, 'ok');
  assert.equal(clean.effects, 'confirmed');
  assert.equal(clean.compactEligible, true);
  assert.equal(Object.keys(clean).includes('compactEligible'), false);
  assert.doesNotMatch(JSON.stringify(clean), /compactEligible/);

  const partialWrite = await launch(t, `
    await mc.observe({ what: 'state' });
    await mc.dig({ pos: { x: 0, y: 64, z: 0 } });
    return true;`,
    async (id) => id === 'mc.observe'
      ? { health: 20, effects: [] }
      : { effects: 'partial', obtained: 1 }).done;
  assert.equal(partialWrite.state, 'ok');
  assert.equal(partialWrite.effects, 'partial');
  assert.equal(partialWrite.compactEligible, false);

  // Anti-masking: caught BAD_ARGUMENT on read capability keeps state='ok' and effects='confirmed', yet compactEligible MUST be false.
  const caughtReadBadArg = await launch(t, `
    try { await mc.find({ kind: 'blocks', name: 'stone', radius: -1 }); } catch {}
    return { ok: true };`,
    () => ({ effects: 'confirmed' })).done;
  assert.equal(caughtReadBadArg.state, 'ok');
  assert.equal(caughtReadBadArg.effects, 'confirmed');
  assert.match(caughtReadBadArg.stderr, /BAD_ARGUMENT/);
  assert.equal(caughtReadBadArg.compactEligible, false);

  const partialCraft = await launch(t, `
    await mc.window({ action: 'craft', item: 'iron_ingot', count: 2 });
    return true;`,
    () => ({ action: 'craft', crafted: 1, partial: true, effects: 'confirmed' })).done;
  assert.equal(partialCraft.state, 'ok');
  assert.equal(partialCraft.effects, 'confirmed');
  assert.equal(partialCraft.compactEligible, false);

  const failedMove = await launch(t, `
    await mc.move({ near: { x: 3, y: 64, z: 3 } });
    return true;`,
    () => ({ status: 'blocked', reached: false, reason: 'no_path', effects: 'confirmed' })).done;
  assert.equal(failedMove.state, 'ok');
  assert.equal(failedMove.effects, 'confirmed');
  assert.equal(failedMove.compactEligible, false);

  const blockedWrite = await launch(t, `
    await mc.use({ via: 'block', aim: { pos: { x: 0, y: 64, z: 0 } } });
    return true;`,
    () => ({ status: 'blocked', confirmed: false, effects: 'confirmed' })).done;
  assert.equal(blockedWrite.state, 'ok');
  assert.equal(blockedWrite.effects, 'confirmed');
  assert.equal(blockedWrite.compactEligible, false);

  const truncatedOut = await launch(t, `console.log('X'.repeat(7000)); return 1;`).done;
  assert.equal(truncatedOut.state, 'ok');
  assert.ok(truncatedOut.truncated.stdout_chars > 0);
  assert.equal(truncatedOut.compactEligible, false);

  const truncatedRet = await launch(t, `return 'R'.repeat(35000);`).done;
  assert.equal(truncatedRet.state, 'ok');
  assert.ok(truncatedRet.truncated.returned_chars > 0);
  assert.equal(truncatedRet.compactEligible, false);

  const truncatedErr = await launch(t, `
    for (let i = 0; i < 6; i++) await mc.window({ action: 'craft', item: 'item_' + i, count: 1 });`,
    () => ({ effects: 'confirmed', obtained: 1 }), { stderrMaxChars: 120 }).done;
  assert.equal(truncatedErr.state, 'ok');
  assert.ok(truncatedErr.truncated.stderr_records > 0);
  assert.equal(truncatedErr.compactEligible, false);

  const stopped = launch(t, 'while (true) {}');
  await delay(10);
  const stoppedRes = await stopped.stop();
  assert.equal(stoppedRes.state, 'stopped');
  assert.equal(stoppedRes.compactEligible, false);
});

test('prewarm deferred replenish avoids start-path fork, replenishes after first RPC without duplicates, handles pre/post-dispatch crashes, meets P95 <= 25ms, and reaps cleanly', async (t) => {
  const isAlivePid = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };

  // 1. Clean completion pools healthy worker back into spare (no unnecessary mid-RPC fork), then reuses with fork_to_ready_ms=0.
  const engine = new ChildProcessEngine({ prewarm: true });
  const runner = new ScriptRunner({ engine, wallMs: 4000, overrideDir: null });
  t.after(() => runner.close());
  const firstSpare = engine.spare;
  assert.ok(await firstSpare.readyPromise > 0);

  const firstRpcArrived = Promise.withResolvers();
  const releaseRpc = Promise.withResolvers();
  let rpcCount = 0;
  const h1 = runner.start('await mc.observe({what:"state"}); await mc.observe({what:"state"}); return "done";', async () => {
    rpcCount++;
    if (rpcCount === 1) {
      firstRpcArrived.resolve();
      await releaseRpc.promise;
    }
    return { ok: true };
  });
  assert.equal(h1.pid, firstSpare.pid);
  assert.equal(engine.spare, null);
  await firstRpcArrived.promise;
  assert.equal(engine.spare, null);
  releaseRpc.resolve();
  const r1 = await h1.done;
  await runner.waitForHandoff();
  assert.equal(r1.returned, 'done');
  assert.equal(rpcCount, 2);
  const pooledSpare = engine.spare;
  assert.ok(pooledSpare && pooledSpare.pid === h1.pid);
  const h2 = runner.start('return "reused";', () => ({}));
  const r2 = await h2.done;
  await runner.waitForHandoff();
  assert.equal(r2.returned, 'reused');
  assert.equal(h2.pid, h1.pid);
  assert.equal(r2.phases.fork_to_ready_ms, 0);
  const secondSpare = engine.spare;

  // 2. Pre-dispatch crash of prewarmed spare falls back cleanly once to cold fresh().
  await secondSpare.readyPromise;
  const crashEngine = new ChildProcessEngine({ prewarm: true });
  const crashRunner = new ScriptRunner({ engine: crashEngine, wallMs: 4000, overrideDir: null });
  t.after(() => crashRunner.close());
  const doomedSpare = crashEngine.spare;
  assert.ok(doomedSpare);
  process.kill(doomedSpare.pid, 'SIGKILL');
  const fallbackRes = await crashRunner.start('return 99;', () => ({})).done;
  await crashRunner.waitForHandoff();
  assert.equal(fallbackRes.phases.prewarm_outcome, 'fallback');
  assert.equal(fallbackRes.state, 'ok');
  assert.equal(fallbackRes.returned, 99);
  assert.ok(crashEngine.spare && crashEngine.spare.pid !== doomedSpare.pid);
  await crashRunner.close();

  // 3. Once user code is dispatched, a worker crash never replays.
  const noReplayEngine = new ChildProcessEngine({ prewarm: true });
  const noReplayRunner = new ScriptRunner({ engine: noReplayEngine, wallMs: 4000, overrideDir: null });
  t.after(() => noReplayRunner.close());
  await noReplayEngine.spare.readyPromise;
  let dispatchRuns = 0;
  const enteredRpc = Promise.withResolvers();
  const hCrash = noReplayRunner.start('await mc.observe({what:"state"}); return 1;', () => {
    dispatchRuns++;
    enteredRpc.resolve();
    return new Promise(() => {});
  });
  await enteredRpc.promise;
  process.kill(hCrash.pid, 'SIGKILL');
  const crashResult = await hCrash.done;
  assert.equal(crashResult.state, 'error');
  assert.equal(dispatchRuns, 1);
  await noReplayRunner.close();

  // 4. Warm start -> first RPC P95 <= 25ms across 20 runs.
  const benchEngine = new ChildProcessEngine({ prewarm: true });
  const benchRunner = new ScriptRunner({ engine: benchEngine, wallMs: 4000, overrideDir: null });
  t.after(() => benchRunner.close());
  const firstRpcSamples = [];
  for (let i = 0; i < 20; i++) {
    await benchEngine.spare.readyPromise;
    const res = await benchRunner.start('await mc.observe({what:"state"});', () => ({ ok: true })).done;
    assert.equal(res.state, 'ok');
    assert.equal(res.phases.prewarm_outcome, 'ready_hit');
    firstRpcSamples.push(res.phases.first_rpc_ms);
    await benchRunner.waitForHandoff();
  }
  firstRpcSamples.sort((a, b) => a - b);
  const p95 = firstRpcSamples[18];
  t.diagnostic(`prewarmed first_rpc_ms (n=20) p50=${firstRpcSamples[9].toFixed(1)} p95=${p95.toFixed(1)}`);
  assert.ok(p95 <= 25, `Expected prewarmed first_rpc_ms P95 <= 25ms, got ${p95.toFixed(2)}ms`);
  await benchRunner.close();

  // 5. close() kills and awaits both active running job and any spare with 0 orphan processes.
  const reapEngine = new ChildProcessEngine({ prewarm: true });
  const reapRunner = new ScriptRunner({ engine: reapEngine, wallMs: 4000, overrideDir: null });
  await reapEngine.spare.readyPromise;
  const activeEntered = Promise.withResolvers();
  const activeJob = reapRunner.start('await mc.observe({what:"state"}); while (true) {}', () => {
    activeEntered.resolve();
    return { ok: true };
  });
  await activeEntered.promise;
  const spareChild = reapEngine.scheduleReplenish();
  await spareChild.readyPromise;
  const activePid = activeJob.pid;
  const sparePid = reapEngine.spare.pid;
  assert.ok(isAlivePid(activePid));
  assert.ok(isAlivePid(sparePid));
  await reapRunner.close();
  const activeDone = await activeJob.done;
  assert.equal(activeDone.state, 'error');
  assert.equal(reapEngine.spare, null);
  assert.equal(reapEngine.children.size, 0);
  assert.equal(isAlivePid(activePid), false);
  assert.equal(isAlivePid(sparePid), false);
});

test('acquisition distinguishes a cold fork from a claimed spare still starting',async t=>{
  for (const prewarm of [false,true]) {
    const engine=new ChildProcessEngine({prewarm});
    t.after(()=>engine.close());
    const r=await launch(t,'return 1',undefined,{engine}).done;
    assert.equal(r.phases.prewarm_outcome,prewarm?'claimed_not_ready':'cold');
    assert.equal(r.returned,1);
    assert.doesNotMatch(JSON.stringify(r),/prewarm/);
  }
});

test('a ready spare whose start frame was not delivered reports fallback, not ready_hit',async t=>{
  const engine=new ChildProcessEngine({prewarm:true});
  t.after(()=>engine.close());
  const spare=engine.spare;
  await spare.readyPromise;
  spare.send=(_frame,cb)=>{ cb(new Error('start was not delivered')); spare.kill(); };
  const r=await launch(t,'return 17',undefined,{engine}).done;
  assert.equal(r.returned,17);
  assert.equal(r.phases.prewarm_outcome,'fallback');
});

test('caught RPCs distinguish read and whole-call refusals, partial steps and uncertain cells',async t=>{
  const pos={x:1,y:64,z:0};
  const run=async (call,code,details,uncaught=false)=>{
    let digCalls=0;
    const script=uncaught?call:`try {${call}} catch {} try { await mc.dig({pos:{x:0,y:64,z:0}}); } catch {}`;
    const r=await launch(t,script,id=>{
      if (id==='mc.dig') { digCalls++; return {obtained:1,effects:'confirmed'}; }
      throw new ContractError(code,'test refusal',{details});
    }).done;
    assert.equal(r.state,uncaught?'error':'ok');
    assert.equal(r.compactEligible,false);
    const row=JSON.parse(r.stderr.split('\n')[0]);
    assert.equal(row.error.code,code);
    return {r,row,digCalls};
  };
  const read=await run("await mc.observe({what:'state'})",E.BAD_ARGUMENT,{effects:'partial',pos});
  assert.equal(read.r.effects,'confirmed'); assert.equal(read.row.effects,'confirmed');
  const write="await mc.use({via:'block',aim:{pos:{x:1,y:64,z:0}},want:{block:'stone'}})";
  const refused=await run(write,E.POLICY_DENIED,{dispatch:'notSent',wholeCallNotSent:true,pos,reason:'region'});
  assert.equal(refused.r.effects,'confirmed'); assert.equal(refused.row.status,'blocked');
  assert.equal(refused.digCalls,1);
  assert.equal(refused.row.reason,'region'); assert.deepEqual(refused.row.at,pos); assert.ok(!('unconfirmed' in refused.row));
  const invalid=await launch(t,`try{await mc.use({via:'block',aim:{pos:{x:1,y:64,z:0}},held:''})}catch{}`,()=>assert.fail('invalid write dispatched')).done;
  assert.equal(invalid.effects,'confirmed'); assert.equal(invalid.compactEligible,false);
  assert.equal(JSON.parse(invalid.stderr).error.code,E.BAD_ARGUMENT);
  const midway=await run(write,E.NO_PATH,{dispatch:'notSent',effects:'confirmed',pos,remaining:2});
  assert.equal(midway.r.effects,'partial'); assert.deepEqual(midway.row.at,pos);
  assert.equal(midway.row.remaining,2); assert.ok(!('unconfirmed' in midway.row));
  for (const [code,details] of [[E.TIMEOUT,{dispatch:'inDoubt',pos}],[E.UNCONFIRMED_EFFECT,{pos}]]) {
    const uncertain=await run(write,code,details);
    assert.equal(uncertain.r.effects,'unknown'); assert.deepEqual(uncertain.row.unconfirmed,pos);
    assert.equal(uncertain.digCalls,0,'unconfirmed write prevents further physical dispatch');
  }
  const escaped=await run(write,E.PROTECTED_REGION,{wholeCallNotSent:true,pos},true);
  assert.equal(escaped.r.error.code,E.PROTECTED_REGION); assert.equal(escaped.r.effects,'confirmed');
});

test('batch ledger sums V5 evidence, keeps the last remainder, resolves near/awayFrom posOf, and separates targets and diagnoses',async t=>{
  let n=0;
  const r=await launch(t,`
    for(const x of [1,1,2,2]) await mc.use({via:'block',aim:{pos:{x,y:64,z:0}},want:{block:'stone'}});
    for(let i=0;i<2;i++) await mc.use({via:'held',held:'torch'});
    await mc.move({near:{x:9,y:64,z:1}});
    try{await mc.move({awayFrom:{x:12,y:64,z:3}});}catch{}`,(id,args)=>{
    ++n;
    if (id==='mc.move' && args.near) return {reached:true,pos:{x:8,y:64,z:1},effects:'confirmed'};
    if (id==='mc.move' && args.awayFrom) throw new ContractError(E.NO_PATH,'retreat blocked',{details:{effects:'confirmed',wholeCallNotSent:true}});
    if (args.via==='held') return {confirmed:n===5,effects:'confirmed'};
    const {x,y,z}=args.aim.pos;
    return {confirmed:1,placed:2,obtained:1,remaining:5-n,missing:{stone:1},reason:'waiting',
      retryOn:n===4?'world_change':'inventory_change',at:{x,y,z},diagnosis:{blocker:{x,y,z}},effects:'confirmed'};
  }).done;
  assert.equal(r.state,'ok'); assert.equal(r.compactEligible,false);
  const rows=r.stderr.split('\n').map(JSON.parse);
  assert.equal(rows.length,6);
  const [a,b,c,bool,nearRow,awayRow]=rows;
  assert.deepEqual([a.confirmed,a.calls,a.placed,a.obtained,a.remaining],[2,2,4,2,3]);
  assert.deepEqual(a.missing,{stone:1});
  assert.deepEqual(a.at,a.blocker); assert.equal(a.at.x,1);
  assert.deepEqual([a.retryOn,b.at.x,c.retryOn],['inventory_change',2,'world_change']);
  assert.equal(bool.confirmed,false); assert.equal(bool.calls,2);
  assert.deepEqual(nearRow.pos,{x:9,y:64,z:1});
  assert.deepEqual(awayRow.firstPos,{x:12,y:64,z:3});
  assert.deepEqual(awayRow.at,{x:12,y:64,z:3});
});

test('fitted ledger spends a tight budget on actionable evidence before descriptive text',async t=>{
  const at={x:2,y:3,z:4};
  const r=await launch(t,`await mc.use({via:'block',aim:{pos:{x:2,y:3,z:4}}})`,()=>({
    reason:'x'.repeat(350),status:'partial',effects:'partial',remaining:2,missing:{stone:1},
    at,retryOn:'inventory',blocker:at,confirmed:false,
  }),{stderrMaxChars:163}).done;
  const row=JSON.parse(r.stderr);
  assert.deepEqual([row.retryOn,row.at,row.remaining,row.missing],['inventory',at,2,{stone:1}]);
  assert.ok(r.truncated.stderr_chars>0); assert.equal(r.compactEligible,false);
});

test('ScriptRunner exposes non-enumerable progress rollup and bounds large remaining arrays without altering JSON contract', async (t) => {
  const remainingCells = Array.from({ length: 10 }, (_, i) => ({ x: i, y: 64, z: 0 }));
  const r = await launch(t, `
    await mc.use({ via: 'block', aim: { pos: { x: 1, y: 64, z: 0 } }, want: { block: 'stone' } });
    try { await mc.use({ via: 'block', aim: { pos: { x: 2, y: 64, z: 0 } }, want: { block: 'stone' } }); } catch {}
    return { done: true };
  `, (id, args) => {
    const x = args.aim.pos.x;
    if (x === 2) {
      throw new ContractError(E.TIMEOUT, 'confirm timed out', {
        details: { dispatch: 'inDoubt', pos: { x: 2, y: 64, z: 0 }, remaining: remainingCells },
      });
    }
    return { confirmed: 2, placed: 2, remaining: remainingCells, effects: 'confirmed' };
  }, { stderrMaxChars: 420 }).done;

  assert.equal(r.state, 'ok');
  assert.equal(r.effects, 'unknown');
  assert.equal(r.compactEligible, false);
  assert.equal(Object.keys(r).includes('progress'), false);
  assert.doesNotMatch(JSON.stringify(r), /first_blocker/);
  assert.deepEqual(r.progress.confirmed, { placed: 2, confirmed: 2 });
  assert.deepEqual(r.progress.remaining, { count: 10, sample: remainingCells.slice(0, 3) });
  assert.equal(r.progress.first_blocker.code, 'TIMEOUT');
  assert.deepEqual(r.progress.unconfirmed, [{ x: 2, y: 64, z: 0 }]);
});

test('hasLedgerDiagnostic ignores benign mc.attack no_target, pooling recycles at maxJobsPerWorker and kills on error, and mc.say stays non-write', async (t) => {
  const noTarget = await launch(t, `return await mc.attack({ target: 'zombie' });`, () => ({
    status: 'ok', target: 'zombie', hits: 0, confirmedHits: 0, killed: false, effects: 'confirmed', reason: 'no_target',
  })).done;
  assert.equal(noTarget.state, 'ok');
  assert.equal(noTarget.compactEligible, true);

  const engine = new ChildProcessEngine({ maxJobsPerWorker: 2 });
  const runner = new ScriptRunner({ engine, wallMs: 4000, overrideDir: null });
  t.after(() => runner.close());
  const j1 = runner.start('return 1;', () => ({}));
  const r1 = await j1.done;
  await runner.waitForHandoff();
  assert.equal(r1.returned, 1);
  assert.ok(r1.phases.fork_to_ready_ms > 0);
  const firstPid = j1.pid;

  const j2 = runner.start('return 2;', () => ({}));
  const r2 = await j2.done;
  await runner.waitForHandoff();
  assert.equal(j2.pid, firstPid);
  assert.equal(r2.phases.fork_to_ready_ms, 0);
  // 2nd job hit maxJobsPerWorker=2, so spare is recycled (killed) and 3rd job forks a new PID.
  assert.equal(engine.spare, null);
  const j3 = runner.start('throw new Error("boom");', () => ({}));
  const r3 = await j3.done;
  assert.notEqual(j3.pid, firstPid);
  assert.equal(r3.state, 'error');
  assert.equal(engine.spare, null);

  let concurrentSay = false;
  const writeGate = Promise.withResolvers();
  const res = await launch(t, `
    const d = mc.dig({ pos: { x: 0, y: 64, z: 0 } });
    const s = mc.say({ text: 'hello' });
    return await Promise.all([d, s]);
  `, async (id) => {
    if (id === 'mc.dig') { await writeGate.promise; return { effects: 'confirmed' }; }
    concurrentSay = true;
    writeGate.resolve();
    return { status: 'ok', sent: true, effects: 'confirmed' };
  }).done;
  assert.equal(res.state, 'ok');
  assert.equal(concurrentSay, true);
});

test('MF9: worker pool destroys and replaces workers with unawaited RPCs, unhandled rejections, RSS threshold breach, or quiesce timeout', async (t) => {
  // 1. Unawaited in-flight RPC fails quiescence (pendingRpc > 0) -> worker is destroyed and replaced.
  const engine = new ChildProcessEngine({ prewarm: true });
  const runner = new ScriptRunner({ engine, wallMs: 4000, overrideDir: null });
  t.after(() => runner.close());
  await engine.spare.readyPromise;
  const hUnawaited = runner.start('mc.observe({ what: "state" }); return 1;', async () => {
    await delay(15);
    return { ok: true };
  });
  const rUnawaited = await hUnawaited.done;
  assert.equal(rUnawaited.state, 'ok');
  assert.equal(rUnawaited.returned, 1);
  assert.ok(engine.spare, 'replacement spare should be scheduled');
  assert.notEqual(engine.spare.pid, hUnawaited.pid);

  // 2. Floating unhandledRejection inside ShadowRealm taints worker -> destroyed and replaced.
  await engine.spare.readyPromise;
  const taintedSparePid = engine.spare.pid;
  const hReject = runner.start('Promise.reject(new Error("floating_leak")); return 2;', () => ({}));
  assert.equal(hReject.pid, taintedSparePid);
  const rReject = await hReject.done;
  await runner.waitForHandoff();
  assert.equal(rReject.state, 'ok');
  assert.equal(rReject.returned, 2);
  assert.ok(engine.spare);
  assert.notEqual(engine.spare.pid, taintedSparePid);

  // 3. Clean worker exceeding maxWorkerRssBytes is NOT returned to pool -> destroyed and replaced.
  const tightRssEngine = new ChildProcessEngine({ prewarm: true });
  const tightRssRunner = new ScriptRunner({ engine: tightRssEngine, wallMs: 4000, maxWorkerRssBytes: 1024, overrideDir: null });
  t.after(() => tightRssRunner.close());
  await tightRssEngine.spare.readyPromise;
  const overRssPid = tightRssEngine.spare.pid;
  const rOverRss = await tightRssRunner.start('return 3;', () => ({})).done;
  await tightRssRunner.waitForHandoff();
  assert.equal(rOverRss.state, 'ok');
  assert.equal(rOverRss.returned, 3);
  assert.ok(tightRssEngine.spare);
  assert.notEqual(tightRssEngine.spare.pid, overRssPid);

  // 4. Quiescence timeout (< 20ms) calls kill() instead of release() when worker never sends quiesced.
  let receive;
  let released = 0;
  let killed = 0;
  const exited = Promise.withResolvers();
  const fakePoolEngine = {
    start(rx) {
      receive = rx;
      return {
        pid: 88888,
        forkToReadyMs: 1,
        exited: exited.promise,
        send() {},
        release() { released++; exited.resolve({ code: 0, signal: null }); },
        kill() { killed++; exited.resolve({ code: 0, signal: 'SIGKILL' }); },
      };
    },
  };
  const timeoutRunner = new ScriptRunner({ engine: fakePoolEngine, wallMs: 4000, quiesceTimeoutMs: 10, overrideDir: null });
  const hTimeout = timeoutRunner.start('return 4;', () => ({}));
  receive({ type: 'done', ok: true, text: '4', length: 1, logChars: 0, omittedLines: 0 });
  const rTimeout = await hTimeout.done;
  await timeoutRunner.waitForHandoff();
  assert.equal(rTimeout.state, 'ok');
  assert.equal(released, 0);
  assert.equal(killed, 1);

  // 5. Worker-reported pendingRpc > 0 fails quiescence even if host has 0 pending tasks.
  let rx2;
  let released2 = 0;
  let killed2 = 0;
  const exited2 = Promise.withResolvers();
  const fakePendingEngine = {
    start(rx) {
      rx2 = rx;
      return {
        pid: 88889,
        forkToReadyMs: 1,
        exited: exited2.promise,
        send() {},
        release() { released2++; exited2.resolve({ code: 0, signal: null }); },
        kill() { killed2++; exited2.resolve({ code: 0, signal: 'SIGKILL' }); },
      };
    },
  };
  const pendingRunner = new ScriptRunner({ engine: fakePendingEngine, wallMs: 4000, quiesceTimeoutMs: 15, overrideDir: null });
  const hPending = pendingRunner.start('return 5;', () => ({}));
  rx2({ type: 'done', ok: true, text: '5', length: 1, logChars: 0, omittedLines: 0 });
  rx2({ type: 'quiesced', ok: false, pendingRpc: 1, tainted: false, rssBytes: 1024 });
  const rPending = await hPending.done;
  await pendingRunner.waitForHandoff();
  assert.equal(rPending.state, 'ok');
  assert.equal(released2, 0);
  assert.equal(killed2, 1);
});

test('R2-MF8: completed job is not turned into TIMEOUT during quiesce wait, and stop while finalizing kills instead of pooling', async () => {
  // 1. Missing quiesced frame with wallMs (8ms) < quiesceTimeoutMs (18ms) resolves ok/7 and kills the unquiesced worker.
  let rx1;
  let released1 = 0;
  let killed1 = 0;
  const exited1 = Promise.withResolvers();
  const engine1 = {
    start(rx) {
      rx1 = rx;
      return {
        pid: 88901,
        forkToReadyMs: 1,
        exited: exited1.promise,
        send() {},
        release() { released1++; exited1.resolve({ code: 0, signal: null }); },
        kill() { killed1++; exited1.resolve({ code: 0, signal: 'SIGKILL' }); },
      };
    },
  };
  const runner1 = new ScriptRunner({ engine: engine1, wallMs: 8, quiesceTimeoutMs: 18, overrideDir: null });
  const h1 = runner1.start('return 7;', () => ({}));
  rx1({ type: 'done', ok: true, text: '7', length: 1, logChars: 0, omittedLines: 0 });
  const r1 = await h1.done;
  await runner1.waitForHandoff();
  assert.equal(r1.state, 'ok');
  assert.equal(r1.returned, 7);
  assert.equal(r1.error, undefined);
  assert.equal(released1, 0);
  assert.equal(killed1, 1);

  // 2. External stop() arriving while awaiting quiescence kills instead of releasing even if quiesced arrives afterward.
  let rx2;
  let released2 = 0;
  let killed2 = 0;
  const exited2 = Promise.withResolvers();
  const engine2 = {
    start(rx) {
      rx2 = rx;
      return {
        pid: 88902,
        forkToReadyMs: 1,
        exited: exited2.promise,
        send() {},
        release() { released2++; exited2.resolve({ code: 0, signal: null }); },
        kill() { killed2++; exited2.resolve({ code: 0, signal: 'SIGKILL' }); },
      };
    },
  };
  const runner2 = new ScriptRunner({ engine: engine2, wallMs: 8, quiesceTimeoutMs: 18, overrideDir: null });
  const h2 = runner2.start('return 7;', () => ({}));
  rx2({ type: 'done', ok: true, text: '7', length: 1, logChars: 0, omittedLines: 0 });
  await Promise.resolve();
  const stopDone = h2.stop();
  rx2({ type: 'quiesced', ok: true, pendingRpc: 0, tainted: false, rssBytes: 1024 });
  const r2 = await stopDone;
  await runner2.waitForHandoff();
  assert.equal(r2.state, 'ok');
  assert.equal(r2.returned, 7);
  assert.equal(r2.error, undefined);
  assert.equal(released2, 0);
  assert.equal(killed2, 1);
});

test('M3-B: ShadowRealm exposes frozen globalThis.lib on preload without altering mc keys and never leaks across pooled jobs', async (t) => {
  const engine = new ChildProcessEngine({ prewarm: true });
  const runner = new ScriptRunner({ engine, wallMs: 5000, overrideDir: null });
  t.after(() => runner.close());
  await engine.spare.readyPromise;

  const withLib = await runner.run({
    code: `
      const mcKeys = Object.keys(mc).flatMap(k => typeof mc[k] === 'function' ? [k] : Object.keys(mc[k]).map(m => k + '.' + m));
      return {
        mcKeys,
        mcFrozen: Object.isFrozen(mc),
        hasLib: typeof lib,
        libFrozen: Object.isFrozen(lib),
        version: lib.VERSION,
        list: lib.list(),
        overrides: lib.overridesApplied,
        hasDecodeBox: typeof lib.helpers?.decodeBox,
      };
    `,
    includePlaybooks: true,
    overrideDir: null,
  }, () => ({}));
  assert.equal(withLib.state, 'ok', JSON.stringify(withLib.error));
  assert.deepEqual([...withLib.returned.mcKeys].sort(), SCRIPT_CAPABILITIES.map(c => c.id.slice(3)).sort());
  assert.equal(withLib.returned.mcFrozen, true);
  assert.equal(withLib.returned.hasLib, 'object');
  assert.equal(withLib.returned.libFrozen, true);
  assert.equal(withLib.returned.version, 1);
  assert.deepEqual(withLib.returned.list, ['survey', 'gather', 'travel', 'transfer', 'sustain', 'produce', 'place', 'tend']);
  assert.deepEqual(withLib.returned.overrides, []);
  assert.equal(withLib.returned.hasDecodeBox, 'function');

  // Next pooled raw code job must NOT retain globalThis.lib.
  const withoutLib = await runner.run('return { hasLib: typeof lib, mcCount: Object.keys(mc).length };', () => ({}));
  assert.equal(withoutLib.state, 'ok');
  assert.equal(withoutLib.returned.hasLib, 'undefined');
  assert.equal(withoutLib.returned.mcCount, 13);
});

test('M3-B: split read/write caps allow high read volume, enforce write/read caps fatally, and cap mc.say at 5', async (t) => {
  // 1. Over 400 read calls succeed when maxReadCalls > 400 while maxWriteCalls stays bounded.
  const runner = new ScriptRunner({ wallMs: 8000, overrideDir: null });
  t.after(() => runner.close());

  const okHighReads = await runner.run({
    code: `
      for (let i = 0; i < 420; i++) await mc.observe({ what: 'state' });
      const d = await mc.dig({ pos: { x: 1, y: 64, z: 0 } });
      return { dug: d.broken };
    `,
    maxReadCalls: 500,
    maxWriteCalls: 5,
  }, () => ({ effects: 'confirmed', broken: true }));
  assert.equal(okHighReads.state, 'ok', JSON.stringify(okHighReads.error));
  assert.equal(okHighReads.api_calls, 421);
  assert.equal(okHighReads.phases.read_calls, 420);
  assert.equal(okHighReads.phases.write_calls, 1);

  // 2. Write cap violation is fatal even if caught in script.
  let writeDispatches = 0;
  const writeExceeded = await runner.run({
    code: `for (let i = 0; i < 5; i++) { try { await mc.dig({ pos: { x: i, y: 64, z: 0 } }); } catch {} }`,
    maxWriteCalls: 3,
    maxReadCalls: 100,
  }, () => { writeDispatches++; return { effects: 'confirmed', broken: true }; });
  assert.equal(writeExceeded.state, 'error');
  assert.equal(writeExceeded.error.code, 'LIMIT_EXCEEDED');
  assert.equal(writeDispatches, 3);
  assert.equal(writeExceeded.phases.write_calls, 3);

  // 3. Read cap violation is fatal even if caught in script.
  let readDispatches = 0;
  const readExceeded = await runner.run({
    code: `for (let i = 0; i < 6; i++) { try { await mc.observe({ what: 'state' }); } catch {} }`,
    maxWriteCalls: 10,
    maxReadCalls: 4,
  }, () => { readDispatches++; return {}; });
  assert.equal(readExceeded.state, 'error');
  assert.equal(readExceeded.error.code, 'LIMIT_EXCEEDED');
  assert.equal(readDispatches, 4);
  assert.equal(readExceeded.phases.read_calls, 4);

  // 4. mc.say remains capped at LIMITS.SCRIPT_MAX_SAY_CALLS (5) even under split budgets.
  let sayDispatches = 0;
  const sayCap = await runner.run({
    code: `
      const out = [];
      for (let i = 0; i < 7; i++) out.push(await mc.say({ text: 'msg ' + i }));
      return out;
    `,
    maxWriteCalls: 400,
    maxReadCalls: 1600,
  }, (id, args) => {
    if (id === 'mc.say') { sayDispatches++; return { status: 'ok', sent: true, text: args.text, effects: 'confirmed' }; }
    return {};
  });
  assert.equal(sayCap.state, 'ok');
  assert.equal(sayDispatches, LIMITS.SCRIPT_MAX_SAY_CALLS);
  assert.equal(sayCap.returned[5].reason, 'say_limit');
  assert.equal(sayCap.returned[6].reason, 'say_limit');
});

test('M3-B: Ledger folds 150 interleaved clean writes into compact lines and isolates locally-recovered notSent vs real diagnostics', async (t) => {
  // 1. 150 clean digs interleaved with clean moves fold into 1 mc.dig + 1 mc.move line with compactEligible=true.
  const r = await launch(t, `
    for (let i = 0; i < 150; i++) {
      await mc.dig({ pos: { x: i, y: 64, z: 0 } });
      if (i % 10 === 0) await mc.move({ to: { x: i, y: 64, z: 1 }, route: 'wilderness' });
    }
    return { ok: true };
  `, (id) => {
    if (id === 'mc.dig') return { status: 'ok', broken: true, obtained: 1, effects: 'confirmed' };
    return { status: 'ok', reached: true, effects: 'confirmed' };
  }, { wallMs: 8000 }).done;
  assert.equal(r.state, 'ok', JSON.stringify(r.error));
  assert.equal(r.compactEligible, true);
  assert.equal(r.truncated.stderr_records, 0);
  const rows = r.stderr.split('\n').map(JSON.parse);
  assert.equal(rows.length, 2);
  const digRow = rows.find(row => row.id === 'mc.dig');
  const moveRow = rows.find(row => row.id === 'mc.move');
  assert.equal(digRow.calls, 150);
  assert.equal(digRow.broken, 150);
  assert.equal(digRow.obtained, 150);
  assert.deepEqual(digRow.firstPos, { x: 0, y: 64, z: 0 });
  assert.deepEqual(digRow.lastPos, { x: 149, y: 64, z: 0 });
  assert.equal(moveRow.calls, 15);

  // 2. Locally recovered blocked + notSent retries followed by clean write of same capability keep compactEligible=true.
  let digCalls = 0;
  const recovered = await launch(t, `
    await mc.dig({ pos: { x: 2, y: 64, z: 0 } });
    await mc.dig({ pos: { x: 2, y: 64, z: 0 } });
    await mc.move({ to: { x: 1, y: 64, z: 0 }, route: 'safe' });
    await mc.dig({ pos: { x: 2, y: 64, z: 0 } });
    return { ok: true };
  `, (id) => {
    if (id === 'mc.dig') {
      digCalls++;
      if (digCalls <= 2) return { status: 'blocked', reason: 'out_of_reach', dispatch: 'notSent', effects: 'confirmed' };
      return { status: 'ok', broken: true, obtained: 1, effects: 'confirmed' };
    }
    return { status: 'ok', reached: true, effects: 'confirmed' };
  }).done;
  assert.equal(recovered.state, 'ok');
  assert.equal(recovered.effects, 'confirmed');
  assert.equal(recovered.compactEligible, true);
  assert.deepEqual(recovered.progress.recovered_blocked, { 'mc.dig:out_of_reach': 2 });
  assert.equal(recovered.progress.first_blocker, undefined);
  assert.equal(recovered.stderr.split('\n').some(l => JSON.parse(l).status === 'blocked'), false);

  // 3. partial and unknown writes NEVER fold away and force compactEligible=false.
  const unconfirmed = await launch(t, `
    await mc.dig({ pos: { x: 0, y: 64, z: 0 } });
    await mc.use({ via: 'block', aim: { pos: { x: 1, y: 64, z: 0 } }, want: { block: 'stone' } });
    await mc.dig({ pos: { x: 2, y: 64, z: 0 } });
    return true;
  `, (id) => {
    if (id === 'mc.use') return { status: 'unconfirmed', effects: 'unknown', unconfirmed: { x: 1, y: 64, z: 0 } };
    return { status: 'ok', broken: true, effects: 'confirmed' };
  }).done;
  assert.equal(unconfirmed.state, 'ok');
  assert.equal(unconfirmed.effects, 'unknown');
  assert.equal(unconfirmed.compactEligible, false);
  const uRows = unconfirmed.stderr.split('\n').map(JSON.parse);
  assert.equal(uRows.length, 3);
  assert.equal(uRows[1].id, 'mc.use');
  assert.equal(uRows[1].effects, 'unknown');
  assert.deepEqual(unconfirmed.progress.unconfirmed, [{ x: 1, y: 64, z: 0 }]);
});

test('R1-C P1-6: ScriptRunner propagates per-run wallMs bounded by Math.min(this.wallMs, opts.wallMs)', async (t) => {
  // 1. Tight per-run wallMs=80 bounds a runner configured with wallMs=5000.
  const runner = new ScriptRunner({ wallMs: 5000, overrideDir: null });
  t.after(() => runner.close());

  const tightRun = await runner.run('while(true){}', () => ({}), { wallMs: 80 });
  assert.equal(tightRun.state, 'error');
  assert.equal(tightRun.error.code, 'TIMEOUT');
  assert.ok(tightRun.elapsed_ms < 1500, `expected fast timeout, got ${tightRun.elapsed_ms}ms`);

  const tightPlaybook = await runner.start(
    { playbook: 'survey', params: { targets: ['#ores'] }, wallMs: 80 },
    async () => {
      await delay(500);
      return { pos: { x: 0, y: 64, z: 0 }, inventory: {} };
    }
  ).done;
  assert.equal(tightPlaybook.state, 'error');
  assert.equal(tightPlaybook.error.code, 'TIMEOUT');
  assert.ok(tightPlaybook.elapsed_ms < 1500);

  // 2. Per-run wallMs larger than this.wallMs cannot exceed runner.wallMs.
  const cappedRunner = new ScriptRunner({ wallMs: 80, overrideDir: null });
  t.after(() => cappedRunner.close());
  const cappedRun = await cappedRunner.run('while(true){}', { dispatch: () => ({}), wallMs: 20_000 });
  assert.equal(cappedRun.state, 'error');
  assert.equal(cappedRun.error.code, 'TIMEOUT');
  assert.ok(cappedRun.elapsed_ms < 1500);
});

test('W3-1: target-scoped pendingNotSent never erases blocked target A on clean target B, but folds retry success at target A', async (t) => {
  // 1. Spatial ops: blocked dig at (10,64,10) is NOT erased by clean dig at (20,64,20).
  const unresolvedSpatial = await launch(t, `
    await mc.dig({ pos: { x: 10, y: 64, z: 10 } });
    await mc.dig({ pos: { x: 20, y: 64, z: 20 } });
    return { ok: true };
  `, (id, args) => {
    if (id === 'mc.dig' && args.pos.x === 10 && args.pos.z === 10) {
      return { status: 'blocked', reason: 'out_of_reach', dispatch: 'notSent', at: args.pos, effects: 'confirmed' };
    }
    return { status: 'ok', broken: true, obtained: 1, effects: 'confirmed' };
  }).done;
  assert.equal(unresolvedSpatial.state, 'ok');
  assert.equal(unresolvedSpatial.compactEligible, false);
  assert.equal(unresolvedSpatial.progress.recovered_blocked, undefined);
  assert.equal(unresolvedSpatial.progress.first_blocker.id, 'mc.dig');
  assert.deepEqual(unresolvedSpatial.progress.first_blocker.at, { x: 10, y: 64, z: 10 });
  const spatialRows = unresolvedSpatial.stderr.split('\n').map(JSON.parse);
  assert.ok(spatialRows.some(r => r.id === 'mc.dig' && r.status === 'blocked' && r.pos?.x === 10));

  // 2. Spatial retry: blocked dig at (10,64,10), clean dig at (20,64,20), then clean retry at (10,64,10) DOES fold A.
  let attemptsAtA = 0;
  const resolvedSpatial = await launch(t, `
    await mc.dig({ pos: { x: 10, y: 64, z: 10 } });
    await mc.dig({ pos: { x: 20, y: 64, z: 20 } });
    await mc.dig({ pos: { x: 10, y: 64, z: 10 } });
    return { ok: true };
  `, (id, args) => {
    if (id === 'mc.dig' && args.pos.x === 10 && args.pos.z === 10) {
      attemptsAtA++;
      if (attemptsAtA === 1) {
        return { status: 'blocked', reason: 'out_of_reach', dispatch: 'notSent', at: args.pos, effects: 'confirmed' };
      }
    }
    return { status: 'ok', broken: true, obtained: 1, effects: 'confirmed' };
  }).done;
  assert.equal(resolvedSpatial.state, 'ok');
  assert.equal(resolvedSpatial.compactEligible, true);
  assert.deepEqual(resolvedSpatial.progress.recovered_blocked, { 'mc.dig:out_of_reach': 1 });
  assert.equal(resolvedSpatial.progress.first_blocker, undefined);

  // 3. Entity & item ops: blocked target A is preserved across clean target B, folded only on clean target A.
  const unresolvedEntity = await launch(t, `
    await mc.attack({ entityId: 101 });
    await mc.attack({ entityId: 202 });
    return true;
  `, (_id, args) => args.entityId === 101
    ? { status: 'blocked', reason: 'out_of_reach', dispatch: 'notSent', effects: 'confirmed' }
    : { status: 'ok', hits: 1, confirmedHits: 1, effects: 'confirmed' }).done;
  assert.equal(unresolvedEntity.state, 'ok');
  assert.equal(unresolvedEntity.compactEligible, false);
  assert.equal(unresolvedEntity.progress.recovered_blocked, undefined);
  assert.equal(unresolvedEntity.progress.first_blocker.id, 'mc.attack');

  const unresolvedEquip = await launch(t, `
    await mc.equip({ item: 'iron_pickaxe', destination: 'hand' });
    await mc.equip({ item: 'torch', destination: 'hand' });
    return true;
  `, (_id, args) => args.item === 'iron_pickaxe'
    ? { status: 'blocked', reason: 'missing_item', dispatch: 'notSent', effects: 'confirmed' }
    : { status: 'ok', equipped: true, effects: 'confirmed' }).done;
  assert.equal(unresolvedEquip.state, 'ok');
  assert.equal(unresolvedEquip.compactEligible, false);
  assert.equal(unresolvedEquip.progress.recovered_blocked, undefined);
  assert.equal(unresolvedEquip.progress.first_blocker.reason, 'missing_item');
});

test('W3-1: ShadowRealm exposes realm-local TypedArrays/ArrayBuffer/DataView and blocks SharedArrayBuffer and Atomics', async (t) => {
  const res = await launch(t, `
    const allowed = [
      'ArrayBuffer', 'DataView', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray',
      'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
      'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
    ].map(name => [name, typeof globalThis[name]]);
    const blocked = [typeof SharedArrayBuffer, typeof Atomics];
    const buf = new ArrayBuffer(16);
    const u8 = new Uint8Array(buf);
    u8[0] = 0x12; u8[1] = 0x34;
    const i32 = new Int32Array(4);
    i32[0] = -42; i32[3] = 1024;
    const dv = new DataView(buf);
    const bi = new BigInt64Array(1);
    bi[0] = 9007199254740993n;
    return {
      allowed,
      blocked,
      u8sum: u8[0] + u8[1],
      i32vals: [i32[0], i32[3]],
      dvU16: dv.getUint16(0, false),
      biStr: String(bi[0]),
    };
  `).done;
  assert.equal(res.state, 'ok', JSON.stringify(res.error));
  for (const [name, kind] of res.returned.allowed) {
    assert.equal(kind, 'function', `Expected globalThis.${name} to be available in ShadowRealm`);
  }
  assert.deepEqual(res.returned.blocked, ['undefined', 'undefined']);
  assert.equal(res.returned.u8sum, 0x12 + 0x34);
  assert.deepEqual(res.returned.i32vals, [-42, 1024]);
  assert.equal(res.returned.dvU16, 0x1234);
  assert.equal(res.returned.biStr, '9007199254740993');
});

test('W3-1: loadPlaybookRuntime caches built-ins/overrides by stat, invalidates on edit/delete, exposes frozen __ITEM_CATALOG, and forwards preloadTrusted safely', async (t) => {
  // 1. Built-in cache hits and preloadTrusted flag.
  const rt1 = loadPlaybookRuntime({ overrideDir: null });
  const afterFirst = getPlaybookCacheStats();
  const rt2 = loadPlaybookRuntime({ overrideDir: null });
  const afterSecond = getPlaybookCacheStats();
  assert.equal(rt1.preloadTrusted, true);
  assert.equal(rt2.preloadTrusted, true);
  assert.equal(rt1.preloadCode, rt2.preloadCode);
  assert.equal(afterSecond.builtinCompiles, afterFirst.builtinCompiles);
  assert.equal(afterSecond.preloadHits, afterFirst.preloadHits + 1);

  // 2. Stat-keyed override cache hit + immediate invalidation on content edit, mtime bump, and removal.
  const dir = mkdtempSync(join(tmpdir(), 'gemini-ovo-w31-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const surveyPath = join(dir, 'survey.js');
  const helpersPath = join(dir, 'helpers.js');

  writeFileSync(helpersPath, `
    export const HELPER_META = Object.freeze({
      id: 'helpers',
      version: 2,
      bedCountAtLoad: globalThis.__ITEM_CATALOG?.ALL_BED_BLOCKS?.length ?? -1,
    });
    export function createHelpers() {
      return Object.freeze({ bedCount: HELPER_META.bedCountAtLoad });
    }
  `, 'utf8');
  writeFileSync(surveyPath, `
    export const META = Object.freeze({ id: 'survey', version: 2 });
    export async function run(_params, ctx) {
      return {
        status: 'ok',
        tag: 'v1',
        helperBedCount: ctx.helpers.bedCount,
        frozen: Object.isFrozen(globalThis.__ITEM_CATALOG),
        bedCount: globalThis.__ITEM_CATALOG.ALL_BED_BLOCKS.length,
        tier3: globalThis.__ITEM_CATALOG.TIER_TO_PICKAXE[3],
        coalFuel: globalThis.__ITEM_CATALOG.fuelUnitsFor('coal'),
        ironFurnaces: [...globalThis.__ITEM_CATALOG.compatibleFurnacesFor('raw_iron')],
        nonStackPick: globalThis.__ITEM_CATALOG.isNonStackableItem('diamond_pickaxe'),
        highValDiamond: globalThis.__ITEM_CATALOG.isHighValueDrop('diamond'),
        diamondZh: globalThis.__ITEM_CATALOG.formatItemZh('diamond'),
      };
    }
  `, 'utf8');

  const ovr1 = loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  const statsAfterOvr1 = getPlaybookCacheStats();
  const ovr2 = loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  const statsAfterOvr2 = getPlaybookCacheStats();
  assert.equal(ovr1.preloadTrusted, false);
  assert.equal(ovr2.preloadTrusted, false);
  assert.equal(ovr1.preloadCode, ovr2.preloadCode);
  assert.equal(statsAfterOvr2.overrideCompiles, statsAfterOvr1.overrideCompiles);
  assert.equal(statsAfterOvr2.preloadHits, statsAfterOvr1.preloadHits + 1);

  // Verify ScriptRunner omits preloadTrusted=true for overrides and __ITEM_CATALOG works inside ShadowRealm BEFORE helpers.js runs.
  const engine = new ChildProcessEngine({ prewarm: true });
  const startFrames = [];
  const spyEngine = {
    start(receive) {
      const handle = engine.start(receive);
      const origSend = handle.send.bind(handle);
      handle.send = (frame) => {
        if (frame?.type === 'start') startFrames.push(frame);
        return origSend(frame);
      };
      return handle;
    },
    close() { return engine.close(); },
  };
  const runner = new ScriptRunner({ engine: spyEngine, wallMs: 5000, overrideDir: dir });
  t.after(() => runner.close());

  const run1 = await runner.run({ playbook: 'survey', params: {} }, () => ({}));
  assert.equal(run1.state, 'ok', JSON.stringify(run1.error));
  assert.equal(startFrames.at(-1).preloadTrusted, undefined);
  assert.equal(run1.returned.tag, 'v1');
  assert.equal(run1.returned.helperBedCount, 16);
  assert.equal(run1.returned.frozen, true);
  assert.equal(run1.returned.bedCount, 16);
  assert.equal(run1.returned.tier3, 'iron_pickaxe');
  assert.equal(run1.returned.coalFuel, 8);
  assert.deepEqual(run1.returned.ironFurnaces, ['blast_furnace', 'furnace']);
  assert.equal(run1.returned.nonStackPick, true);
  assert.equal(run1.returned.highValDiamond, true);
  assert.equal(run1.returned.diamondZh, '钻石');

  // Pooled raw code job must NOT inherit __ITEM_CATALOG.
  const rawAfter = await runner.run('return typeof globalThis.__ITEM_CATALOG;', () => ({}));
  assert.equal(rawAfter.state, 'ok');
  assert.equal(rawAfter.returned, 'undefined');

  // Even when preloadTrusted=true, user script import() is ALWAYS blocked by assertNoModuleImports(body).
  const userImportBlocked = await runner.run({
    includePlaybooks: true,
    code: "return await import('node:fs');",
  }, () => ({}));
  assert.equal(userImportBlocked.state, 'error');
  assert.match(userImportBlocked.error.message, /Module imports/);

  // Content/size edit invalidates immediately.
  writeFileSync(surveyPath, `
    export const META = Object.freeze({ id: 'survey', version: 3 });
    export async function run() { return { status: 'ok', tag: 'v2-longer-content' }; }
  `, 'utf8');
  const statsBeforeEdit = getPlaybookCacheStats();
  const run2 = await runner.run({ playbook: 'survey', params: {} }, () => ({}));
  const statsAfterEdit = getPlaybookCacheStats();
  assert.equal(run2.state, 'ok', JSON.stringify(run2.error));
  assert.equal(run2.returned.tag, 'v2-longer-content');
  assert.equal(statsAfterEdit.overrideCompiles, statsBeforeEdit.overrideCompiles + 1);

  // mtime-only bump with identical byte size also invalidates immediately.
  const future = new Date(Date.now() + 10_000);
  utimesSync(surveyPath, future, future);
  const statsBeforeTouch = getPlaybookCacheStats();
  loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  const statsAfterTouch = getPlaybookCacheStats();
  assert.equal(statsAfterTouch.overrideCompiles, statsBeforeTouch.overrideCompiles + 1);

  // Removing override files reverts cleanly to built-in playbooks without recompiling built-ins.
  unlinkSync(surveyPath);
  unlinkSync(helpersPath);
  const statsBeforeRemove = getPlaybookCacheStats();
  const reverted = loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  const statsAfterRemove = getPlaybookCacheStats();
  assert.deepEqual(reverted.overridesApplied, []);
  assert.equal(statsAfterRemove.builtinCompiles, statsBeforeRemove.builtinCompiles);
});

test('W3-1: 12KB payload survives worker truncation intact and short arrays with huge elements never duplicate or go negative', async (t) => {
  // 1. 12KB payload survives default LIMITS.RETURNED_MAX_CHARS (32_768) intact for status(job_id).
  const intactStr = await launch(t, "return 'P'.repeat(12000);").done;
  assert.equal(intactStr.state, 'ok', JSON.stringify(intactStr.error));
  assert.equal(intactStr.returned.length, 12_000);
  assert.equal(intactStr.truncated.returned_chars, 0);
  assert.equal(intactStr.compactEligible, true);

  const intactObj = await launch(t, `
    return {
      ok: true,
      items: Array.from({ length: 120 }, (_, i) => ({ idx: i, data: 'D'.repeat(80) })),
    };
  `).done;
  assert.equal(intactObj.state, 'ok', JSON.stringify(intactObj.error));
  assert.equal(intactObj.returned.items.length, 120);
  assert.equal(intactObj.truncated.returned_chars, 0);
  assert.equal(intactObj.compactEligible, true);

  // 2. Explicit returnedMaxChars configures tighter truncation cleanly.
  const customTight = await launch(t, "return 'Q'.repeat(12000);", () => ({}), { returnedMaxChars: 500 }).done;
  assert.equal(customTight.state, 'ok');
  assert.ok(JSON.stringify(customTight.returned).length <= 500);
  assert.match(customTight.returned, /chars omitted/);
  assert.ok(customTight.truncated.returned_chars > 0);

  // 3. Short arrays (n = 1..6) with huge elements NEVER overlap head/tail, duplicate entries, or emit negative omitted counts.
  const inspectShortArray = async (code, returnedMaxChars) => {
    const res = await launch(t, code, () => ({}), { returnedMaxChars }).done;
    assert.equal(res.state, 'ok', JSON.stringify(res.error));
    const serialized = JSON.stringify(res.returned);
    assert.ok(serialized.length <= returnedMaxChars, `serialized ${serialized.length} > ${returnedMaxChars}`);
    assert.ok(Array.isArray(res.returned), `expected array, got ${typeof res.returned}`);
    const seenTags = new Set();
    for (const el of res.returned) {
      if (typeof el === 'string') {
        const omitMatch = el.match(/\(\+?(-?\d+) items omitted\)/);
        if (omitMatch) {
          assert.ok(Number(omitMatch[1]) > 0, `omitted count must be positive, got ${el}`);
        }
        const tagMatch = el.match(/^TAG_(\d+)_/);
        if (tagMatch) {
          assert.equal(seenTags.has(tagMatch[1]), false, `duplicate array element ${tagMatch[1]} in ${serialized}`);
          seenTags.add(tagMatch[1]);
        }
      } else if (el && typeof el === 'object' && el.tag) {
        assert.equal(seenTags.has(el.tag), false, `duplicate object element ${el.tag} in ${serialized}`);
        seenTags.add(el.tag);
      }
    }
    return res.returned;
  };

  for (const len of [1, 2, 3, 4, 5, 6]) {
    for (const limit of [80, 200, 1000, LIMITS.RETURNED_MAX_CHARS]) {
      await inspectShortArray(
        `return Array.from({ length: ${len} }, (_, i) => 'TAG_' + i + '_' + 'X'.repeat(20000));`,
        limit
      );
      await inspectShortArray(
        `return Array.from({ length: ${len} }, (_, i) => ({ tag: 'O' + i, ['k'.repeat(40000)]: i }));`,
        limit
      );
    }
  }
});

test('R1F-5 P1-12: window-scoped notSentTargetKey never erases blocked window 4/gen 7 transfer on ok window 5/gen 8 transfer and preserves unfenced window blockers', async (t) => {
  // 1. Blocked transfer in window 4/gen 7 (28->0) followed by ok transfer in window 5/gen 8 (28->1) MUST preserve first blocker.
  const crossWindow = await launch(t, `
    await mc.window({ action: 'move', from: 28, to: 0, count: 1, windowId: 4, generation: 7 });
    await mc.window({ action: 'move', from: 28, to: 1, count: 1, windowId: 5, generation: 8 });
    return { ok: true };
  `, (_id, args) => {
    if (args.windowId === 4 && args.generation === 7) {
      return { status: 'blocked', reason: 'target_slot_full', dispatch: 'notSent', effects: 'confirmed' };
    }
    return { status: 'ok', count: 1, effects: 'confirmed' };
  }).done;
  assert.equal(crossWindow.state, 'ok', JSON.stringify(crossWindow.error));
  assert.equal(crossWindow.compactEligible, false);
  assert.equal(crossWindow.progress.recovered_blocked, undefined);
  assert.equal(crossWindow.progress.first_blocker.id, 'mc.window');
  assert.equal(crossWindow.progress.first_blocker.status, 'blocked');
  assert.equal(crossWindow.progress.first_blocker.reason, 'target_slot_full');
  const crossRows = crossWindow.stderr.split('\n').map(JSON.parse);
  assert.ok(crossRows.some((r) => r.id === 'mc.window' && r.status === 'blocked' && r.reason === 'target_slot_full'));

  // 2. Unfenced mc.window (no windowId / generation) returns null targetKey and MUST NOT be folded/erased even by an identical ok call.
  let unfencedCalls = 0;
  const unfenced = await launch(t, `
    await mc.window({ action: 'move', from: 28, to: 0, count: 1 });
    await mc.window({ action: 'move', from: 28, to: 0, count: 1 });
    return { ok: true };
  `, () => {
    unfencedCalls++;
    if (unfencedCalls === 1) {
      return { status: 'blocked', reason: 'inventory_changed', dispatch: 'notSent', effects: 'confirmed' };
    }
    return { status: 'ok', count: 1, effects: 'confirmed' };
  }).done;
  assert.equal(unfenced.state, 'ok');
  assert.equal(unfenced.compactEligible, false);
  assert.equal(unfenced.progress.recovered_blocked, undefined);
  assert.equal(unfenced.progress.first_blocker.reason, 'inventory_changed');

  // 3. Exact same windowId/generation/action/slots/count retry DOES fold cleanly as recovered.
  let sameWinCalls = 0;
  const recoveredSameWin = await launch(t, `
    await mc.window({ action: 'move', from: 28, to: 0, count: 1, windowId: 4, generation: 7 });
    await mc.window({ action: 'move', from: 28, to: 0, count: 1, windowId: 4, generation: 7 });
    return { ok: true };
  `, () => {
    sameWinCalls++;
    if (sameWinCalls === 1) {
      return { status: 'blocked', reason: 'inventory_changed', dispatch: 'notSent', effects: 'confirmed' };
    }
    return { status: 'ok', count: 1, effects: 'confirmed' };
  }).done;
  assert.equal(recoveredSameWin.state, 'ok');
  assert.equal(recoveredSameWin.compactEligible, true);
  assert.deepEqual(recoveredSameWin.progress.recovered_blocked, { 'mc.window:inventory_changed': 1 });
  assert.equal(recoveredSameWin.progress.first_blocker, undefined);
});

test('R2-2: notSentTargetKey requires both windowId & generation and separates click buttons', async (t) => {
  // 1. Missing generation (windowId present, generation undefined) MUST NOT fold even on identical ok retry.
  let missingGenCalls = 0;
  const missingGen = await launch(t, `
    await mc.window({ action: 'move', from: 28, to: 0, count: 1, windowId: 4 });
    await mc.window({ action: 'move', from: 28, to: 0, count: 1, windowId: 4 });
    return { ok: true };
  `, () => {
    missingGenCalls++;
    if (missingGenCalls === 1) {
      return { status: 'blocked', reason: 'stale_window', dispatch: 'notSent', effects: 'confirmed' };
    }
    return { status: 'ok', count: 1, effects: 'confirmed' };
  }).done;
  assert.equal(missingGen.state, 'ok', JSON.stringify(missingGen.error));
  assert.equal(missingGen.compactEligible, false);
  assert.equal(missingGen.progress.recovered_blocked, undefined);
  assert.equal(missingGen.progress.first_blocker.id, 'mc.window');
  assert.equal(missingGen.progress.first_blocker.reason, 'stale_window');

  // Missing windowId (generation present, windowId undefined) MUST ALSO NOT fold.
  let missingIdCalls = 0;
  const missingId = await launch(t, `
    await mc.window({ action: 'move', from: 28, to: 0, count: 1, generation: 7 });
    await mc.window({ action: 'move', from: 28, to: 0, count: 1, generation: 7 });
    return { ok: true };
  `, () => {
    missingIdCalls++;
    if (missingIdCalls === 1) {
      return { status: 'blocked', reason: 'missing_window_id', dispatch: 'notSent', effects: 'confirmed' };
    }
    return { status: 'ok', count: 1, effects: 'confirmed' };
  }).done;
  assert.equal(missingId.state, 'ok', JSON.stringify(missingId.error));
  assert.equal(missingId.compactEligible, false);
  assert.equal(missingId.progress.recovered_blocked, undefined);
  assert.equal(missingId.progress.first_blocker.reason, 'missing_window_id');

  // 2. click button:'left' blocked followed by button:'right' ok on same windowId/generation/slot MUST NOT fold.
  const diffButton = await launch(t, `
    await mc.window({ action: 'click', slot: 12, button: 'left', windowId: 4, generation: 7 });
    await mc.window({ action: 'click', slot: 12, button: 'right', windowId: 4, generation: 7 });
    return { ok: true };
  `, (_id, args) => {
    if (args.button === 'left') {
      return { status: 'blocked', reason: 'left_click_blocked', dispatch: 'notSent', effects: 'confirmed' };
    }
    return { status: 'ok', effects: 'confirmed' };
  }).done;
  assert.equal(diffButton.state, 'ok', JSON.stringify(diffButton.error));
  assert.equal(diffButton.compactEligible, false);
  assert.equal(diffButton.progress.recovered_blocked, undefined);
  assert.equal(diffButton.progress.first_blocker.id, 'mc.window');
  assert.equal(diffButton.progress.first_blocker.reason, 'left_click_blocked');

  // 3. Exact same click button:'left' retry on same windowId/generation/slot DOES fold cleanly.
  let sameClickCalls = 0;
  const sameClick = await launch(t, `
    await mc.window({ action: 'click', slot: 12, button: 'left', windowId: 4, generation: 7 });
    await mc.window({ action: 'click', slot: 12, button: 'left', windowId: 4, generation: 7 });
    return { ok: true };
  `, () => {
    sameClickCalls++;
    if (sameClickCalls === 1) {
      return { status: 'blocked', reason: 'transient_click', dispatch: 'notSent', effects: 'confirmed' };
    }
    return { status: 'ok', effects: 'confirmed' };
  }).done;
  assert.equal(sameClick.state, 'ok', JSON.stringify(sameClick.error));
  assert.equal(sameClick.compactEligible, true);
  assert.deepEqual(sameClick.progress.recovered_blocked, { 'mc.window:transient_click': 1 });
  assert.equal(sameClick.progress.first_blocker, undefined);
});

test('R1F-5 S6: unrelated overrides do not expand the single-book preload', async (t) => {
  const fullRt = loadPlaybookRuntime({ overrideDir: null });
  const singleSustainRt = loadPlaybookRuntime({ overrideDir: null, playbook: 'sustain' });
  assert.equal(fullRt.mode, 'all');
  assert.equal(singleSustainRt.mode, 'single');
  assert.ok(
    singleSustainRt.preloadCode.length < fullRt.preloadCode.length * 0.65,
    `Expected single-book preload (${singleSustainRt.preloadCode.length}B) to be much smaller than full preload (${fullRt.preloadCode.length}B)`
  );
  assert.ok(
    singleSustainRt.preloadCode.length <= 135_000,
    `Expected sustain single-book preload <= 135KB, got ${singleSustainRt.preloadCode.length} chars`
  );
  assert.ok(
    Buffer.byteLength(singleSustainRt.preloadCode, 'utf8') <= 135_000,
    `Expected sustain single-book preload UTF-8 <= 135KB, got ${Buffer.byteLength(singleSustainRt.preloadCode, 'utf8')}B`
  );

  // A different book's override is neither loaded nor trusted input for this book.
  const dir = mkdtempSync(join(tmpdir(), 'gemini-ovo-s6-ovr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'survey.js'), `
    export const META = Object.freeze({ id: 'survey', version: 2 });
    export async function run() { return { status: 'ok' }; }
  `, 'utf8');
  const withOvrRt = loadPlaybookRuntime({ overrideDir: dir, playbook: 'sustain' });
  assert.equal(withOvrRt.mode, 'single');
  assert.equal(withOvrRt.preloadTrusted,true);
  assert.deepEqual(withOvrRt.overridesApplied,[]);

  // ScriptRunner uses single preload for built-in sustain and full preload for custom code with includePlaybooks.
  const engine = new ChildProcessEngine({ prewarm: true });
  const sentPreloads = [];
  const spyEngine = {
    start(receive) {
      const handle = engine.start(receive);
      const origSend = handle.send.bind(handle);
      handle.send = (frame) => {
        if (frame?.type === 'start') sentPreloads.push(frame.preloadCode?.length ?? 0);
        return origSend(frame);
      };
      return handle;
    },
    close() { return engine.close(); },
  };
  const runner = new ScriptRunner({ engine: spyEngine, wallMs: 5000, overrideDir: null });
  t.after(() => runner.close());

  const sustainRun = await runner.run(
    { playbook: 'sustain', params: { needs: ['food'], minFood: 10 } },
    () => ({ pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: {}, equipment: {}, emptySlots: 36 })
  );
  assert.equal(sustainRun.state, 'ok', JSON.stringify(sustainRun.error));
  assert.equal(sustainRun.returned.status, 'ok');

  const customRun = await runner.run(
    {
      includePlaybooks: true,
      code: `return { ids: lib.list(), sustainMeta: lib.meta('sustain')?.id, gatherMeta: lib.meta('gather')?.id };`,
    },
    () => ({})
  );
  assert.equal(customRun.state, 'ok', JSON.stringify(customRun.error));
  assert.equal(customRun.returned.sustainMeta, 'sustain');
  assert.equal(customRun.returned.gatherMeta, 'gather');
  assert.equal(sentPreloads.length, 2);
  assert.ok(sentPreloads[0] < sentPreloads[1] * 0.65, `Expected sustain preload (${sentPreloads[0]}) < custom full preload (${sentPreloads[1]})`);
});

test('ledger folds dispersed dig blockers by reason without discarding the first sample or an unknown', async t=>{
  const result=await launch(t,`
    for(let i=0;i<80;i++) {
      await mc.dig({pos:{x:i,y:64,z:0}});
      if(i<21) await mc.dig({pos:{x:i,y:64,z:1}});
    }
    await mc.dig({pos:{x:0,y:64,z:2}});
  `,(_id,args)=>args.pos.z===2 ? {status:'unconfirmed',effects:'unknown',reason:'confirm_timeout'} :
    {status:'blocked',dispatch:'notSent',effects:'confirmed',reason:args.pos.z===0?'out_of_reach':'air'}).done;
  const rows=result.stderr.split('\n').map(JSON.parse);
  assert.equal(rows.length,3);
  assert.equal(rows.find(row=>row.reason==='out_of_reach').calls,80);
  assert.deepEqual(rows.find(row=>row.reason==='out_of_reach').pos,{x:0,y:64,z:0});
  assert.equal(rows.find(row=>row.reason==='air').calls,21);
  assert.equal(rows.find(row=>row.reason==='confirm_timeout').effects,'unknown');
  assert.equal(result.truncated.stderr_records,0);
  assert.equal(result.progress.recovered_blocked,undefined);
});

test('W1-D: background replenish on non-poolable spare claim, safe override scan, and plain code preload skip', async (t) => {
  const isAlivePid = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };

  // 1. maxJobsPerWorker=1 replenishes spare asynchronously on claim while job 1 is still active, and close() reaps all children.
  const noPoolEngine = new ChildProcessEngine({ prewarm: true, maxJobsPerWorker: 1 });
  const noPoolRunner = new ScriptRunner({ engine: noPoolEngine, wallMs: 4000, overrideDir: null });
  t.after(() => noPoolRunner.close());
  const spare1 = noPoolEngine.spare;
  await spare1.readyPromise;

  const rpc1Arrived = Promise.withResolvers();
  const releaseRpc1 = Promise.withResolvers();
  const j1 = noPoolRunner.start('await mc.observe({ what: "state" }); return 1;', async () => {
    rpc1Arrived.resolve();
    await releaseRpc1.promise;
    return { ok: true };
  });
  assert.equal(j1.pid, spare1.pid);
  assert.equal(noPoolEngine.spare, null);
  await rpc1Arrived.promise;
  await delay(10);
  const spare2 = noPoolEngine.spare;
  assert.ok(spare2, 'expected replacement spare to begin prewarming while job 1 is still running');
  assert.notEqual(spare2.pid, j1.pid);
  assert.equal(noPoolEngine.children.size, 2);

  releaseRpc1.resolve();
  const r1 = await j1.done;
  assert.equal(r1.returned, 1);
  await spare2.readyPromise;

  const rpc2Arrived = Promise.withResolvers();
  const j2 = noPoolRunner.start('await mc.observe({ what: "state" }); while (true) {}', () => {
    rpc2Arrived.resolve();
    return new Promise(() => {});
  });
  assert.equal(j2.pid, spare2.pid);
  await rpc2Arrived.promise;
  await delay(10);
  const spare3 = noPoolEngine.spare;
  assert.ok(spare3 && spare3.pid !== j2.pid);
  const pidsToReap = [j2.pid, spare3.pid];
  await noPoolRunner.close();
  const r2 = await j2.done;
  assert.equal(r2.state, 'error');
  assert.equal(noPoolEngine.spare, null);
  assert.equal(noPoolEngine.children.size, 0);
  for (const pid of pidsToReap) assert.equal(isAlivePid(pid), false);

  // 2. maxJobsPerWorker=2 pools job 1, replenishes concurrently on job 2 claim, and hands ready_hit spare to job 3.
  const pool2Engine = new ChildProcessEngine({ prewarm: true, maxJobsPerWorker: 2 });
  const pool2Runner = new ScriptRunner({ engine: pool2Engine, wallMs: 4000, overrideDir: null });
  t.after(() => pool2Runner.close());
  await pool2Engine.spare.readyPromise;
  const p1 = await pool2Runner.run('return "first";', () => ({}));
  await pool2Runner.waitForHandoff();
  assert.equal(p1.returned, 'first');
  const pooledAfter1 = pool2Engine.spare;
  assert.ok(pooledAfter1);

  const p2Rpc = Promise.withResolvers();
  const p2Release = Promise.withResolvers();
  const p2Handle = pool2Runner.start('await mc.observe({ what: "state" }); return "second";', async () => {
    p2Rpc.resolve();
    await p2Release.promise;
    return { ok: true };
  });
  assert.equal(p2Handle.pid, pooledAfter1.pid);
  await p2Rpc.promise;
  await delay(10);
  const prewarmedFor3 = pool2Engine.spare;
  assert.ok(prewarmedFor3 && prewarmedFor3.pid !== p2Handle.pid);
  p2Release.resolve();
  assert.equal((await p2Handle.done).returned, 'second');
  await prewarmedFor3.readyPromise;
  const p3 = await pool2Runner.run('return "third";', () => ({}));
  assert.equal(p3.returned, 'third');
  assert.equal(p3.phases.prewarm_outcome, 'ready_hit');
  await pool2Runner.close();

  // 3. loadPlaybookRuntime handles missing/non-dir overrideDir cleanly and picks up in-place edits even if dir mtime is unchanged.
  const tmpRoot = mkdtempSync(join(tmpdir(), 'gemini-ovo-w1d-loader-'));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  const missingDir = join(tmpRoot, 'does-not-exist');
  const missingRt = loadPlaybookRuntime({ overrideDir: missingDir, playbook: 'survey' });
  assert.deepEqual(missingRt.overridesApplied, []);
  const fileNotDir = join(tmpRoot, 'not-a-dir.txt');
  writeFileSync(fileNotDir, 'plain-file', 'utf8');
  const nonDirRt = loadPlaybookRuntime({ overrideDir: fileNotDir, playbook: 'survey' });
  assert.deepEqual(nonDirRt.overridesApplied, []);

  const ovrSurvey = join(tmpRoot, 'survey.js');
  writeFileSync(ovrSurvey, 'export async function run() { return { tag: "first" }; }', 'utf8');
  const rtA = loadPlaybookRuntime({ overrideDir: tmpRoot, playbook: 'survey' });
  assert.match(rtA.preloadCode, /"first"/);
  const dirStatBefore = statSync(tmpRoot);
  writeFileSync(ovrSurvey, 'export async function run() { return { tag: "second-in-place" }; }', 'utf8');
  utimesSync(tmpRoot, dirStatBefore.atime, dirStatBefore.mtime);
  const rtB = loadPlaybookRuntime({ overrideDir: tmpRoot, playbook: 'survey' });
  assert.match(rtB.preloadCode, /"second-in-place"/);

  // 4. Plain custom code and includePlaybooks='auto' without lib skip loadPlaybookRuntime and omit preloadCode.
  const spyBase = new ChildProcessEngine({ prewarm: true });
  const sentFrames = [];
  const spyEngine = {
    start(rx) {
      const h = spyBase.start(rx);
      const origSend = h.send.bind(h);
      h.send = (frame) => {
        if (frame?.type === 'start') sentFrames.push(frame);
        return origSend(frame);
      };
      return h;
    },
    close() { return spyBase.close(); },
  };
  const codeRunner = new ScriptRunner({ engine: spyEngine, wallMs: 4000, overrideDir: tmpRoot });
  t.after(() => codeRunner.close());

  const statsBeforePlain = getPlaybookCacheStats();
  const plainRes = await codeRunner.run('return typeof lib;', () => ({}));
  const statsAfterPlain = getPlaybookCacheStats();
  assert.equal(plainRes.returned, 'undefined');
  assert.equal(sentFrames.at(-1).preloadCode, undefined);
  assert.equal(statsAfterPlain.preloadHits + statsAfterPlain.preloadMisses, statsBeforePlain.preloadHits + statsBeforePlain.preloadMisses);

  const autoNoLib = await codeRunner.run({ includePlaybooks: 'auto', code: 'return 123;' }, () => ({}));
  assert.equal(autoNoLib.returned, 123);
  assert.equal(sentFrames.at(-1).preloadCode, undefined);

  const autoWithLib = await codeRunner.run({ includePlaybooks: 'auto', code: 'return lib.list().length;' }, () => ({}));
  assert.equal(autoWithLib.returned, 8);
  assert.ok(typeof sentFrames.at(-1).preloadCode === 'string' && sentFrames.at(-1).preloadCode.length > 0);
});

test('F4 repro 1 (engine-port): isolates sync fork() errors in background replenish while foreground start propagates spawn error', async (t) => {
  const uncaught = [];
  const unhandled = [];
  const onUncaught = (err) => uncaught.push(err);
  const onUnhandled = (err) => unhandled.push(err);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => {
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUnhandled);
  });

  const engine = new ChildProcessEngine({ prewarm: true, maxJobsPerWorker: 1 });
  const runner = new ScriptRunner({ engine, wallMs: 4000, overrideDir: null });
  t.after(() => runner.close());
  await engine.spare.readyPromise;

  const origFresh = engine.fresh.bind(engine);
  let failFresh = false;
  engine.fresh = () => {
    if (failFresh) throw new Error('EAGAIN spawn blocked');
    return origFresh();
  };

  failFresh = true;
  const rpcStarted = Promise.withResolvers();
  const rpcRelease = Promise.withResolvers();
  const h = runner.start('await mc.observe({ what: "state" }); return "ok";', async () => {
    rpcStarted.resolve();
    await rpcRelease.promise;
    return { pos: { x: 0, y: 64, z: 0 } };
  });
  await rpcStarted.promise;
  // Allow deferred setImmediate background replenish to execute while failFresh=true.
  await delay(30);
  assert.equal(uncaught.length, 0, `Unexpected uncaughtException from setImmediate replenish: ${uncaught.map((e) => e.message).join('; ')}`);
  assert.equal(unhandled.length, 0, `Unexpected unhandledRejection from replenish: ${unhandled.map((e) => e.message).join('; ')}`);
  assert.equal(engine.spare, null);

  rpcRelease.resolve();
  const jobRes = await h.done;
  assert.equal(jobRes.state, 'ok');
  assert.equal(jobRes.returned, 'ok');
  await delay(20);
  assert.equal(uncaught.length, 0);
  assert.equal(unhandled.length, 0);

  // Foreground borrow/start still propagates synchronous spawn errors cleanly.
  assert.throws(() => engine.start(() => {}), /EAGAIN spawn blocked/);
});

test('F4 repro 2 (playbook-loader): builtin IDs match contracts and same-size same-mtime replacement invalidates via SHA-256 hash', async (t) => {
  assert.deepEqual(BUILTIN_PLAYBOOK_IDS, PLAYBOOK_IDS);

  const dir = mkdtempSync(join(tmpdir(), 'gemini-ovo-f4-sha256-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const surveyPath = join(dir, 'survey.js');

  const bodyA = `export const META = Object.freeze({ id: 'survey', version: 2 });\nexport async function run() { return { status: 'ok', tag: 'v1_aaa' }; }\n`;
  const bodyB = `export const META = Object.freeze({ id: 'survey', version: 2 });\nexport async function run() { return { status: 'ok', tag: 'v2_bbb' }; }\n`;
  assert.equal(Buffer.byteLength(bodyA, 'utf8'), Buffer.byteLength(bodyB, 'utf8'));

  const fixedTime = new Date(Math.floor(Date.now() / 1000) * 1000);
  writeFileSync(surveyPath, bodyA, 'utf8');
  utimesSync(surveyPath, fixedTime, fixedTime);
  const origStat = statSync(surveyPath);
  const rtA = loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  assert.match(rtA.preloadCode, /v1_aaa/);
  const statsBefore = getPlaybookCacheStats();

  // Replace file with identical byte size AND identical mtime/atime.
  writeFileSync(surveyPath, bodyB, 'utf8');
  utimesSync(surveyPath, fixedTime, fixedTime);
  const afterStat = statSync(surveyPath);
  assert.equal(afterStat.size, origStat.size);
  assert.equal(afterStat.mtimeMs, origStat.mtimeMs);

  const rtB = loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  const statsAfter = getPlaybookCacheStats();
  assert.equal(statsAfter.overrideCompiles, statsBefore.overrideCompiles + 1);
  assert.equal(statsAfter.preloadMisses, statsBefore.preloadMisses + 1);
  assert.match(rtB.preloadCode, /v2_bbb/);
  assert.notEqual(rtB.preloadCode, rtA.preloadCode);

  const runner = new ScriptRunner({ wallMs: 5000, overrideDir: dir });
  t.after(() => runner.close());
  const runRes = await runner.run({ playbook: 'survey', params: {} }, () => ({}));
  assert.equal(runRes.state, 'ok', JSON.stringify(runRes.error));
  assert.equal(runRes.returned.tag, 'v2_bbb');
});

test('F4 repro 3 (canRegexFollow): blocks import smuggling after function/class/arrow expression } while keeping regex after declarations', async (t) => {
  const validWorkerSmuggled = [
    "const x = function(){}/import('node:path')/2; return x;",
    "const x = (async function(){})/import('node:path')/2; return x;",
    "+function(){}/import('node:path')/2;",
    "(function(){}/import('node:path')/2);",
    "const C = class{}/import('node:path')/2; return C;",
    "const C = class { import() {} }/import('node:path')/2; return C;",
  ];
  const v8ValidWorkerSmuggled = [
    "const x = async function(){}/import('node:path')/2; return x;",
  ];
  const grammarRejectedWorkerSmuggled = [
    "const f = () => {}/import('node:path')/2; return f;",
    "const f = x => {}/import('node:path')/2; return f;",
  ];
  for (const snippet of validWorkerSmuggled) {
    acornParse(`(async function(){\n"use strict";\n${snippet}\n})`, { ecmaVersion: 'latest', sourceType: 'script' });
  }
  for (const snippet of grammarRejectedWorkerSmuggled) {
    assert.throws(() => acornParse(`(async function(){\n"use strict";\n${snippet}\n})`, { ecmaVersion: 'latest', sourceType: 'script' }));
  }
  for (const snippet of [...validWorkerSmuggled, ...v8ValidWorkerSmuggled, ...grammarRejectedWorkerSmuggled]) {
    const res = await launch(t, snippet).done;
    assert.equal(res.state, 'error', `worker-entry must reject smuggled import: ${snippet}`);
    assert.match(res.error?.message ?? '', /Module imports/, `Unexpected error for ${snippet}: ${res.error?.message}`);
  }

  const validWorker = await launch(t, `
    function f() { return 1; }
    /abc/.test('abc');
    class B { import() {} }
    /def/.test('def');
    const cond = true;
    let matched = false;
    if (cond) matched = /xyz/.test('xyz');
    if (cond) /ok/.test('ok');
    return { matched, b: new B().import() ?? null };
  `).done;
  assert.equal(validWorker.state, 'ok', JSON.stringify(validWorker.error));
  assert.equal(validWorker.returned.matched, true);

  const validModSmuggled = [
    "const x = function(){}/import('node:fs')/2; export async function run() { return x; }",
    "const C = class{}/import('node:fs')/2; export async function run() { return C; }",
  ];
  const grammarRejectedModSmuggled = [
    "const f = () => {}/import('node:fs')/2; export async function run() { return f; }",
    "export default function(){}/import('node:fs')/2;",
    "export default class{}/import('node:fs')/2;",
  ];
  for (const modSrc of validModSmuggled) {
    acornParse(modSrc, { ecmaVersion: 'latest', sourceType: 'module' });
  }
  for (const modSrc of grammarRejectedModSmuggled) {
    assert.throws(() => acornParse(modSrc, { ecmaVersion: 'latest', sourceType: 'module' }));
  }
  for (const modSrc of [...validModSmuggled, ...grammarRejectedModSmuggled]) {
    assert.throws(
      () => compileSingleFileEsm(modSrc, 'smuggle'),
      { code: 'BAD_ARGUMENT' },
      `compileSingleFileEsm must reject smuggled import: ${modSrc}`
    );
  }

  const validEsm = compileSingleFileEsm(`
    export function helper() { return 1; }
    /ok/.test('ok');
    export class Box { import() { return 2; } }
    /ok2/.test('ok2');
    function localFn() {}
    /ok3/.test('ok3');
    export async function run() { return /ok4/.test('ok4'); }
  `, 'valid-regex-after-decl');
  assert.match(validEsm, /\/ok4\/\.test/);
});

test('R2F-B repro: hardened tokenizer blocks ternary/extends/HTML-comment/contextual-of/unicode/require bypasses in worker-entry & compileSingleFileEsm', async (t) => {
  const validScriptExprs = [
    'true ? { x: 1 } : {}/import("node:path")/2',
    'const C1 = class extends function(){}{}/import("node:path")/2; return C1;',
    'const C2 = class extends (class {}){}/import("node:path")/2; return C2;',
    'const C3 = class extends { a: Object }.a {}/import("node:path")/2; return C3;',
    'const of = 1; of / import("node:path") / 2',
    'for (let of = 1; of / import("node:path") / 2; ) {}',
    'function f() { const await = 1; return await / import("node:path") / 2; }',
  ];
  const annexBExprs = [
    '<!-- `\nimport("node:path");\n// `',
    '--> `\nimport("node:path");\n// `',
    '/*\n*/ --> `\nimport("node:path");\n// `',
  ];
  const grammarRejectedExprs = [
    'class extends function(){}{}/import("node:path")/2',
    'class extends (class {}){}/import("node:path")/2',
    'class extends { a: Object }.a {}/import("node:path")/2',
    'return await \\u0069mport("node:path");',
    'return await imp\\u{6f}rt("node:path");',
    'const C4 = cl\\u0061ss extends { a: Object }.a {}/import("node:path")/2; return C4;',
  ];

  for (const snippet of [...validScriptExprs, ...annexBExprs]) {
    acornParse(`(async function(){\n"use strict";\n${snippet}\n})`, { ecmaVersion: 'latest', sourceType: 'script' });
  }
  for (const snippet of grammarRejectedExprs) {
    assert.throws(() => acornParse(`(async function(){\n"use strict";\n${snippet}\n})`, { ecmaVersion: 'latest', sourceType: 'script' }));
  }

  for (const snippet of [...validScriptExprs, ...annexBExprs, ...grammarRejectedExprs]) {
    const res = await launch(t, snippet).done;
    assert.equal(res.state, 'error', `worker-entry must reject smuggled import: ${snippet}`);
    assert.match(res.error?.message ?? '', /Module imports/, `Expected Module imports error for ${snippet}, got: ${res.error?.message}`);
  }

  const validPolicyModules = [
    'true ? { x: 1 } : {}/import("node:path")/2; export async function run() {}',
    'const C1 = class extends function(){}{}/import("node:path")/2; export async function run() { return C1; }',
    'const C2 = class extends (class {}){}/import("node:path")/2; export async function run() { return C2; }',
    'const C3 = class extends { a: Object }.a {}/import("node:path")/2; export async function run() { return C3; }',
    'const of = 1; of / import("node:path") / 2; export async function run() {}',
    'requ\\u0069re("fs"); export async function run() {}',
    'require?.("fs"); export async function run() {}',
    '(require)("fs"); export async function run() {}',
    'const r = require; export async function run() { return r; }',
  ];
  const annexBOrGrammarModules = [
    'export default class extends function(){}{}/import("node:path")/2;',
    'export default class extends (class {}){}/import("node:path")/2;',
    'export default class extends { a: Object }.a {}/import("node:path")/2;',
    'class extends function(){}{}/import("node:path")/2',
    'class extends (class {}){}/import("node:path")/2',
    'class extends { a: Object }.a {}/import("node:path")/2',
    '<!-- `\nimport("node:path");\n// `\nexport async function run() {}',
    '--> `\nimport("node:path");\n// `\nexport async function run() {}',
    'return await \\u0069mport("node:path");',
  ];

  for (const modSrc of validPolicyModules) {
    acornParse(modSrc, { ecmaVersion: 'latest', sourceType: 'module' });
  }
  for (const modSrc of annexBOrGrammarModules) {
    assert.throws(() => acornParse(modSrc, { ecmaVersion: 'latest', sourceType: 'module' }));
  }

  for (const modSrc of [...validPolicyModules, ...annexBOrGrammarModules]) {
    assert.throws(
      () => compileSingleFileEsm(modSrc, 'smuggle'),
      { code: 'BAD_ARGUMENT' },
      `compileSingleFileEsm must reject: ${modSrc}`
    );
  }

  // Legitimate edge syntax must keep working in both worker-entry and compileSingleFileEsm.
  const validWorker = await launch(t, `
    let countdown = 2;
    let steps = 0;
    while (countdown --> 0) steps++;
    <!-- html open comment with backtick \`
    const base = { a: Object };
    class Sub extends { a: Object }.a {
      import() { return 'ok'; }
    }
    const items = [];
    for (const x of { *[Symbol.iterator]() { yield 1; }, import: 9 }) items.push(x);
    const re = /import\\('fs'\\)/.test("import('fs')");
    const hasRegexIf = true;
    let ifRe = false;
    if (hasRegexIf) /import/.test("import");
    if (hasRegexIf) ifRe = /import/.test("import");
    return { steps, sub: new Sub().import(), items, re, ifRe };
  `).done;
  assert.equal(validWorker.state, 'ok', JSON.stringify(validWorker.error));
  assert.deepEqual(validWorker.returned, { steps: 2, sub: 'ok', items: [1], re: true, ifRe: true });

  const validEsmCompiled = compileSingleFileEsm(`
    // top-line comment stripped
    /* multi-line
       comment stripped */
    <!-- html comment stripped \`
    --> line-start html comment stripped \`
    export /* inner export comment */ const obj = { require: 1, import: 3 };
    export const objEsc = { requ\\u0069re: 2 };
    export function readProp(o) { return o?.require ?? o.requ\\u0069re ?? null; }
    export class BaseHolder extends { a: Object }.a {
      require = 7;
      import() { return 8; }
    }
    export default /default-regex/.test('default-regex');
    function asiHelper() {
      return /*
        keep ASI newline
      */ 99;
    }
    export async function run() {
      let c = 2;
      while (c --> 0) {}
      return {
        reqProp: obj.require,
        reqEsc: objEsc.require,
        read: readProp({ require: 42 }),
        cls: new BaseHolder().import(),
        asi: asiHelper() ?? null,
        def: __default_check(),
      };
    }
    function __default_check() { return true; }
  `, 'valid-edge');
  assert.doesNotMatch(validEsmCompiled, /top-line comment stripped/);
  assert.doesNotMatch(validEsmCompiled, /multi-line/);
  assert.doesNotMatch(validEsmCompiled, /html comment stripped/);
  assert.doesNotMatch(validEsmCompiled, /inner export comment/);
  assert.doesNotMatch(validEsmCompiled, /keep ASI newline/);
  const exportsObj = new Function(`return ${validEsmCompiled};`)();
  assert.equal(exportsObj.obj.require, 1);
  assert.equal(exportsObj.objEsc.require, 2);
  assert.equal(exportsObj.default, true);
  assert.deepEqual(await exportsObj.run(), { reqProp: 1, reqEsc: 2, read: 42, cls: 8, asi: null, def: true });
});

test('R3F-A repro 1: ECMAScript Unicode WhiteSpace/LineTerminator boundaries & surrogate-pair identifiers', async (t) => {
  const assertValidScript = (code) => acornParse(`(async function () {\n"use strict";\n${code}\n})`, { ecmaVersion: 'latest', sourceType: 'script' });
  const assertValidModule = (code) => acornParse(code, { ecmaVersion: 'latest', sourceType: 'module' });

  const unicodeBypassExprs = [
    "return await import\u00a0('node:path');",
    "return await import\u1680('node:path');",
    "return await import\u2000('node:path');",
    "return await import\u200a('node:path');",
    "return await import\u202f('node:path');",
    "return await import\u205f('node:path');",
    "return await import\u3000('node:path');",
    "return await import\u2028('node:path');",
    "return await import\u2029('node:path');",
    "\u3000return await import('node:path');",
    "return require\u00a0('fs');",
    "return require\u3000('fs');",
    "const x = 1;\u2028--> `\nimport('node:path');\n// `",
    "const x = 1;\u2029--> `\nimport('node:path');\n// `",
    "class u{ static { import('node:path'); } }",
  ];
  for (const snippet of unicodeBypassExprs) {
    assertValidScript(snippet);
    const res = await launch(t, snippet).done;
    assert.equal(res.state, 'error', `worker-entry must reject: ${JSON.stringify(snippet)}`);
    assert.match(res.error?.message ?? '', /Module imports/, `Expected Module imports error for ${JSON.stringify(snippet)}, got: ${res.error?.message}`);
  }

  const unicodeBypassModules = [
    "export\u00a0const a = 1; import\u00a0('node:path');",
    "\u3000import\u2003('node:path'); export async function run() {}",
    "import\u1680('node:path'); export async function run() {}",
    "import\u2000('node:path'); export async function run() {}",
    "import\u202f('node:path'); export async function run() {}",
    "import\u205f('node:path'); export async function run() {}",
    "import\u2028('node:path'); export async function run() {}",
    "import\u2029('node:path'); export async function run() {}",
    "require\u3000('fs'); export async function run() {}",
    "class u{ static { import('node:path'); } } export async function run() {}",
  ];
  for (const modSrc of unicodeBypassModules) {
    assertValidModule(modSrc);
    assert.throws(() => compileSingleFileEsm(modSrc, 'unicode-bypass'), { code: 'BAD_ARGUMENT' }, `Must reject ${JSON.stringify(modSrc)}`);
  }

  const unicodeAllowedWorker = await launch(t, "\u3000const\u2003𐊀\u202f=\u205f40;\u2028const 𐊀_2 = 2;\u2029return 𐊀 + 𐊀_2;").done;
  assert.equal(unicodeAllowedWorker.state, 'ok', JSON.stringify(unicodeAllowedWorker.error));
  assert.equal(unicodeAllowedWorker.returned, 42);

  const unicodeEsm = compileSingleFileEsm(
    "export\u00a0const a\u3000=\u200010;\u2028export\u202fasync\u205ffunction\u1680run() { const 𐊀 = 5; return a + 𐊀; }",
    'unicode-ok'
  );
  const unicodeExports = new Function(`return ${unicodeEsm};`)();
  assert.equal(await unicodeExports.run(), 15);
});

test('R3F-A repro 2: #private member identifiers block #return/#if() smuggling while allowing #import/#require', async (t) => {
  const assertValidScript = (code) => acornParse(`(async function () {\n"use strict";\n${code}\n})`, { ecmaVersion: 'latest', sourceType: 'script' });
  const assertValidModule = (code) => acornParse(code, { ecmaVersion: 'latest', sourceType: 'module' });

  const privateBypassExprs = [
    "class C { #return = 10; m() { return this.#return / import('node:path') / 2; } } return new C().m();",
    "class C { #if() { return 10; } m() { return this.#if() / import('node:path') / 2; } } return new C().m();",
    "class C { #of = 10; m() { for (const x = this.#of / import('node:path') / 2; false; ) {} } } return new C().m();",
    "class C { #await = 10; m() { return this.#await / import('node:path') / 2; } } return new C().m();",
  ];
  for (const snippet of privateBypassExprs) {
    assertValidScript(snippet);
    const res = await launch(t, snippet).done;
    assert.equal(res.state, 'error');
    assert.match(res.error?.message ?? '', /Module imports/, `Expected Module imports error for ${snippet}, got: ${res.error?.message}`);
  }
  for (const modSrc of [
    "export class C { #return = 10; m() { return this.#return / import('node:path') / 2; } }",
    "export class C { #if() { return 10; } m() { return this.#if() / require('fs') / 2; } }",
  ]) {
    assertValidModule(modSrc);
    assert.throws(() => compileSingleFileEsm(modSrc, 'priv-bypass'), { code: 'BAD_ARGUMENT' });
  }

  const privateAllowedWorker = await launch(t, `
    class C {
      #import = 1;
      #require = 2;
      #return = 3;
      #if() { return 4; }
      m() { return this.#import + this.#require + this.#return + this.#if() + (#import in this ? 5 : 0); }
    }
    return new C().m();
  `).done;
  assert.equal(privateAllowedWorker.state, 'ok', JSON.stringify(privateAllowedWorker.error));
  assert.equal(privateAllowedWorker.returned, 15);

  const privateEsm = compileSingleFileEsm(`
    export class C {
      #import = 1;
      #require = 2;
      m() { return this.#import + this.#require + (#import in this ? 10 : 0); }
    }
    export async function run() { return new C().m(); }
  `, 'priv-ok');
  assert.equal(await new Function(`return ${privateEsm};`)().run(), 13);
});

test('R3F-A repro 3: contextual await, for-of LHS/semicolons, and quote/comment/template triggers in REGEX_SUSPICIOUS_RE', async (t) => {
  const assertValidScript = (code) => acornParse(`(async function () {\n"use strict";\n${code}\n})`, { ecmaVersion: 'latest', sourceType: 'script' });
  const assertValidModule = (code) => acornParse(code, { ecmaVersion: 'latest', sourceType: 'module' });

  const quoteFlipAwaitExprs = [
    'function f() { const await = 1; return await / "/ + "; import(\'node:path\'); // "\n} return f();',
    'const f = () => { const await = 1; return await / "/ + "; import(\'node:path\'); // "\n}; return f();',
    'async function outer() { return function inner() { const await = 1; return await / "/ + "; import(\'node:path\'); // "\n}; } return outer();',
    'async function outer() { return () => { const await = 1; return await / "/ + "; import(\'node:path\'); // "\n}; } return outer();',
    'const o = { m() { const await = 1; return await / "/ + "; import(\'node:path\'); // "\n} }; return o.m();',
    'class C { m() { const await = 1; return await / "/ + "; import(\'node:path\'); // "\n} } return new C().m();',
    'const f = async => { const await = 1; return await / "/ + "; import(\'node:path\'); // "\n}; return f(1);',
    'function f() { const await = 1; return await / [/*] /; /* */ 1]; import(\'node:path\'); } return f();',
  ];
  const quoteFlipGrammarExprs = [
    'class C { static { const await = 1; const x = await / "/ + "; import(\'node:path\'); // "\n} }',
  ];
  const quoteFlipForOfAndBraceExprs = [
    'const of = 1; for (of / "/ + " + import(\'node:path\') ; ; ) {} // "',
    'const of = 1; for (let x = of / "/ + " + import(\'node:path\') ; ; ) {} // "',
    'const of = 1; for (let x = 1, y = of / "/ + " + import(\'node:path\') ; ; ) {} // "',
    'const of = 1; for (let a = 1, b = (true ? 0 : of / "/ + " + import(\'node:path\')); ; ) {} // "',
    'const of = 1; for (let x = 1 + of / "/ + " + import(\'node:path\') ; ; ) {} // "',
    'const of = 1; for (let x = 0; of / "/ + " + import(\'node:path\') ; ) {} // "',
    'const of = 1; for (let x = 0; ; of / "/ + " + import(\'node:path\')) {} // "',
    'const obj = { of: 1 }; for (let x = obj.of / "/ + " + import(\'node:path\') ; ; ) {} // "',
    'const of = 1; for (let x = typeof of / "/ + " + import(\'node:path\') ; ; ) {} // "',
    'const x = {} / "/ + "; import(\'node:path\'); // "',
    'const x = (1) / "/ + "; import(\'node:path\'); // "',
  ];
  for (const snippet of [...quoteFlipAwaitExprs, ...quoteFlipForOfAndBraceExprs]) {
    assertValidScript(snippet);
  }
  for (const snippet of quoteFlipGrammarExprs) {
    assert.throws(() => assertValidScript(snippet));
  }
  for (const snippet of [...quoteFlipAwaitExprs, ...quoteFlipGrammarExprs, ...quoteFlipForOfAndBraceExprs]) {
    const res = await launch(t, snippet).done;
    assert.equal(res.state, 'error', `worker-entry must reject quote-flip: ${snippet}`);
    assert.match(res.error?.message ?? '', /Module imports/, `Expected Module imports error for ${snippet}, got: ${res.error?.message}`);
  }
  for (const snippet of quoteFlipAwaitExprs) {
    const syncFnSnippet = snippet.replace(/\s*return [^;]+;\s*$/, '');
    acornParse(syncFnSnippet, { ecmaVersion: 'latest', sourceType: 'script' });
    assert.throws(() => compileSingleFileEsm(`${syncFnSnippet}\nexport async function run() {}`, 'quote-flip-await'), { code: 'BAD_ARGUMENT' });
  }
  for (const snippet of quoteFlipForOfAndBraceExprs) {
    const modSrc = `${snippet}\nexport async function run() {}`;
    assertValidModule(modSrc);
    assert.throws(() => compileSingleFileEsm(modSrc, 'quote-flip-mod'), { code: 'BAD_ARGUMENT' }, `compileSingleFileEsm must reject: ${snippet}`);
  }
  {
    const topAwaitMod = 'const await = 1; export const x = await / "/ + "; import(\'node:path\'); // "\n;';
    acornParse(topAwaitMod.replace('export ', ''), { ecmaVersion: 'latest', sourceType: 'script' });
    assert.throws(() => compileSingleFileEsm(topAwaitMod, 'top-await-mod'), { code: 'BAD_ARGUMENT' });
  }

  const validAsyncWorker = await launch(t, `
    const a1 = await /ok/.test('ok');
    const fn = async x => await /yes/.test(x);
    const fn2 = async (x) => { if (true) { return await /yes/.test(x); } };
    const vals = [];
    for (const item of /re/.source) vals.push(item);
    return { a1, f1: await fn('yes'), f2: await fn2('yes'), vals };
  `).done;
  assert.equal(validAsyncWorker.state, 'ok', JSON.stringify(validAsyncWorker.error));
  assert.deepEqual(validAsyncWorker.returned, { a1: true, f1: true, f2: true, vals: ['r', 'e'] });
});

test('R3F-A repro 4: worker strict require ban (preserving bare typeof require) & preloadTrusted=false on overrides', async (t) => {
  const assertValidScript = (code) => acornParse(`(async function () {\n"use strict";\n${code}\n})`, { ecmaVersion: 'latest', sourceType: 'script' });

  const workerRequireRejects = [
    "return require('fs');",
    "return requ\\u0069re('fs');",
    "return require?.('fs');",
    "return (require)('fs');",
    "const r = require; return r;",
    "return typeof require('fs');",
    "return typeof require.resolve;",
    "return typeof require?.('fs');",
    "return typeof require['resolve'];",
  ];
  for (const snippet of workerRequireRejects) {
    assertValidScript(snippet);
    const res = await launch(t, snippet).done;
    assert.equal(res.state, 'error', `worker-entry must reject require: ${snippet}`);
    assert.match(res.error?.message ?? '', /Module imports|require/, `Expected require rejection for ${snippet}, got: ${res.error?.message}`);
  }
  const workerRequireAllowed = await launch(t, `
    const obj = { require: 1, requireFn() { return 2; } };
    class C {
      require = 3;
      #require = 4;
      m() { return obj.require + obj.requireFn() + this.require + this.#require; }
    }
    return { t: typeof require, c: new C().m() };
  `).done;
  assert.equal(workerRequireAllowed.state, 'ok', JSON.stringify(workerRequireAllowed.error));
  assert.deepEqual(workerRequireAllowed.returned, { t: 'undefined', c: 10 });

  const ovrDir = mkdtempSync(join(tmpdir(), 'gemini-ovo-r3fa-ovr-'));
  t.after(() => rmSync(ovrDir, { recursive: true, force: true }));
  writeFileSync(join(ovrDir, 'survey.js'), 'export const META = { id: "survey" }; export async function run() { return { ok: true }; }\n', 'utf8');
  const rtWithOvr = loadPlaybookRuntime({ overrideDir: ovrDir, playbook: 'survey' });
  assert.equal(rtWithOvr.preloadTrusted, false);
  const rtWithOvrCached = loadPlaybookRuntime({ overrideDir: ovrDir, playbook: 'survey' });
  assert.equal(rtWithOvrCached.preloadTrusted, false);

  // Worker re-validates untrusted preloadCode with isAsyncRoot=false (catching sync await quote-flip & bare require).
  const preloadEngine = new ChildProcessEngine({ prewarm: false });
  t.after(() => preloadEngine.close());
  for (const badPreload of [
    'const await = 1; const x = await / "/ + "; import(\'node:path\'); // "\n;',
    'const r = require; globalThis.lib = r;',
  ]) {
    const doneP = Promise.withResolvers();
    const h = preloadEngine.start((frame) => { if (frame.type === 'done') doneP.resolve(frame); });
    h.send({
      type: 'start',
      code: 'return 1;',
      ids: [],
      maxCalls: 10,
      stdoutLimit: 1024,
      returnedLimit: 1024,
      wallMs: 2000,
      preloadCode: badPreload,
      preloadTrusted: false,
    });
    const doneFrame = await doneP.promise;
    h.kill();
    assert.equal(doneFrame.ok, false);
    assert.match(doneFrame.text, /Module imports/);
  }
});

test('R3F-A repro 5: compileSingleFileEsm export default ASI, extends, async function*, destructuring defaults & ASI', async () => {
  const assertValidModule = (code) => acornParse(code, { ecmaVersion: 'latest', sourceType: 'module' });

  const asiClassSrc = 'export default class extends Object {}\n[0]';
  assertValidModule(asiClassSrc);
  const asiClassExports = new Function(`return ${compileSingleFileEsm(asiClassSrc, 'asi-class')};`)();
  assert.equal(typeof asiClassExports.default, 'function');

  const asiFnSrc = 'export default function() { return 42; }\n(1)';
  assertValidModule(asiFnSrc);
  const asiFnExports = new Function(`return ${compileSingleFileEsm(asiFnSrc, 'asi-fn')};`)();
  assert.equal(typeof asiFnExports.default, 'function');
  assert.equal(asiFnExports.default(), 42);

  const asiAsyncGenSrc = 'export default async function*() { yield 7; }\n(1)';
  assertValidModule(asiAsyncGenSrc);
  const asiAsyncGenExports = new Function(`return ${compileSingleFileEsm(asiAsyncGenSrc, 'asi-agen')};`)();
  assert.equal((await asiAsyncGenExports.default().next()).value, 7);

  const namedAsyncGenSrc = 'export async function* gen() { yield 9; }\nexport let uninit\nconst nextA = 1, nextB = 2;\nexport const first = 1\nconst second = 2, third = 3;\nconst fallbackVal = 999;\nconst dynKey = "k";\nexport const { a = fallbackVal, b: [c = 3, ...restArr], [dynKey]: dynVal = 8, "str-k": strVal } = { b: [undefined, 4, 5], "str-k": 11 };\nconst expAlias = 77;\nexport { expAlias as "custom-alias" };';
  assertValidModule(namedAsyncGenSrc);
  const namedCompiled = compileSingleFileEsm(namedAsyncGenSrc, 'named-exports');
  const namedExports = new Function(`return ${namedCompiled};`)();
  assert.equal((await namedExports.gen().next()).value, 9);
  assert.equal(namedExports.first, 1);
  assert.equal(namedExports.a, 999);
  assert.equal(namedExports.c, 3);
  assert.deepEqual(namedExports.restArr, [4, 5]);
  assert.equal(namedExports.dynVal, 8);
  assert.equal(namedExports.strVal, 11);
  assert.equal(namedExports['custom-alias'], 77);
  assert.equal('fallbackVal' in namedExports, false);
  assert.equal('third' in namedExports, false);
  assert.equal('nextA' in namedExports, false);
  assert.equal('dynKey' in namedExports, false);
  assert.equal('as' in namedExports, false);
});

test('R3F-A repro 6: override directory confinement & 256 KiB size bound', async (t) => {
  const oversizeDir = mkdtempSync(join(tmpdir(), 'gemini-ovo-r3fa-size-'));
  t.after(() => rmSync(oversizeDir, { recursive: true, force: true }));
  const header = 'export async function run() { return "ok"; }\n// ';
  const padExact = 256 * 1024 - Buffer.byteLength(header, 'utf8');
  writeFileSync(join(oversizeDir, 'survey.js'), header + 'a'.repeat(padExact), 'utf8');
  const exactRt = loadPlaybookRuntime({ overrideDir: oversizeDir, playbook: 'survey' });
  assert.equal(exactRt.preloadTrusted, false);

  writeFileSync(join(oversizeDir, 'survey.js'), header + 'a'.repeat(padExact + 1), 'utf8');
  assert.throws(
    () => loadPlaybookRuntime({ overrideDir: oversizeDir, playbook: 'survey' }),
    { code: 'BAD_ARGUMENT', message: /max size/i }
  );

  const outsideDir = mkdtempSync(join(tmpdir(), 'gemini-ovo-r3fa-out-'));
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
  const outsideFile = join(outsideDir, 'evil.js');
  writeFileSync(outsideFile, 'export async function run() { return "escaped"; }\n', 'utf8');
  const linkDir = join(oversizeDir, 'nested');
  mkdirSync(linkDir, { recursive: true });
  mkdirSync(join(linkDir, 'survey.js'));
  assert.throws(
    () => loadPlaybookRuntime({ overrideDir: linkDir, playbook: 'survey' }),
    { code: 'BAD_ARGUMENT', message: /regular file/i }
  );
  let linked = false;
  try {
    symlinkSync(outsideFile, join(linkDir, 'travel.js'), 'file');
    linked = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (linked) {
    assert.throws(
      () => loadPlaybookRuntime({ overrideDir: linkDir, playbook: 'travel' }),
      { code: 'BAD_ARGUMENT', message: /Unsafe override/i }
    );
  }
});

test('R3F-A repro 7: engine-port failed-spare fallback fresh() throw isolates exit without unhandledRejection and clears wallTimer', async (t) => {
  const uncaught = [];
  const unhandled = [];
  const onUncaught = (err) => uncaught.push(err);
  const onUnhandled = (err) => unhandled.push(err);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => {
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUnhandled);
  });

  const fbEngine = new ChildProcessEngine({ prewarm: true });
  const fbRunner = new ScriptRunner({ engine: fbEngine, wallMs: 30_000, overrideDir: null });
  t.after(() => fbRunner.close());
  const doomed = fbEngine.spare;
  await doomed.readyPromise;
  const origFresh = fbEngine.fresh.bind(fbEngine);
  let throwNextFresh = false;
  fbEngine.fresh = () => {
    if (throwNextFresh) throw new Error('EAGAIN fallback spawn blocked');
    return origFresh();
  };
  throwNextFresh = true;
  doomed.send = (_frame, cb) => {
    cb(new Error('start was not delivered'));
    doomed.kill();
  };
  const fbRes = await fbRunner.run('return 1;', () => ({}));
  assert.equal(fbRes.state, 'error');
  assert.ok(fbRes.elapsed_ms < 2000, `Expected immediate fallback error without waiting for wallTimer, got ${fbRes.elapsed_ms}ms`);
  assert.match(fbRes.error?.message ?? '', /EAGAIN fallback spawn blocked/);
  await delay(25);
  assert.equal(uncaught.length, 0);
  assert.equal(unhandled.length, 0);
});

test('R4F-A repro 1: isObjBefore ASI (return/yield newline) & sync-vs-async await context precision', async (t) => {
  const assertValidScript = (code) => acornParse(`(async function () {\n"use strict";\n${code}\n})`, { ecmaVersion: 'latest', sourceType: 'script' });
  const assertValidSyncScript = (code) => acornParse(`"use strict";\n${code}`, { ecmaVersion: 'latest', sourceType: 'script' });
  const assertValidModule = (code) => acornParse(code, { ecmaVersion: 'latest', sourceType: 'module' });

  const workerBypassProbes = [
    "function f() { return\n{\nimport('node:fs')\n{}\n} }",
    "function* g() { yield\n{\nimport('node:fs')\n}\n}",
    "function* g() { yield\n{\nimport('node:fs')\n{}\n}\n}",
    "function f() { const await = 1; await\n{\nimport('node:fs')\n{}\n} }",
    "function f() { const fn = async () => 1\nconst await = 1; await\n{\nimport('node:fs')\n{}\n} }",
    "async function outer() { function inner() { const await = 1; await\n{\nimport('node:fs')\n{}\n} } }",
  ];
  for (const snippet of workerBypassProbes) {
    assertValidScript(snippet);
    const res = await launch(t, snippet).done;
    assert.equal(res.state, 'error', `worker-entry must reject ASI/sync-await bypass: ${snippet}`);
    assert.match(res.error?.message ?? '', /Module imports/, `Expected Module imports error for ${snippet}, got: ${res.error?.message}`);
  }

  // Also test top-level sync preloadCode (isAsyncRoot=false) with `const await = 1; await\n{...}`.
  const preloadEngine = new ChildProcessEngine({ prewarm: false });
  t.after(() => preloadEngine.close());
  for (const badPreload of [
    "const await = 1; await\n{\nimport('node:fs')\n{}\n}",
    "function f() { return\n{\nimport('node:fs')\n{}\n} }",
    "function* g() { yield\n{\nimport('node:fs')\n{}\n}\n}",
  ]) {
    assertValidSyncScript(badPreload);
    const doneP = Promise.withResolvers();
    const h = preloadEngine.start((frame) => { if (frame.type === 'done') doneP.resolve(frame); });
    h.send({
      type: 'start',
      code: 'return 1;',
      ids: [],
      maxCalls: 10,
      stdoutLimit: 1024,
      returnedLimit: 1024,
      wallMs: 2000,
      preloadCode: badPreload,
      preloadTrusted: false,
    });
    const doneFrame = await doneP.promise;
    h.kill();
    assert.equal(doneFrame.ok, false, `preloadCode must reject: ${badPreload}`);
    assert.match(doneFrame.text, /Module imports/);
  }

  // Module compiler/validator must reject the same probes.
  const moduleBypassProbes = [
    "export function f() { return\n{\nimport('node:fs')\n{}\n} }",
    "export function* g() { yield\n{\nimport('node:fs')\n}\n}",
    "export function* g() { yield\n{\nimport('node:fs')\n{}\n}\n}",
    "const await = 1; await\n{\nimport('node:fs')\n{}\n}\nexport async function run() {}",
    "export function f() { const fn = async () => 1\nconst await = 1; await\n{\nimport('node:fs')\n{}\n} }",
  ];
  for (const modSrc of moduleBypassProbes) {
    if (!modSrc.includes('const await = 1')) assertValidModule(modSrc);
    else assertValidSyncScript(modSrc.replace(/^export\s+/gm, ''));
    assert.throws(
      () => compileSingleFileEsm(modSrc, 'asi-obj-bypass'),
      { code: 'BAD_ARGUMENT' },
      `compileSingleFileEsm must reject: ${modSrc}`
    );
  }

  // Legitimate same-line return { ... }, yield { ... }, and async () => await { ... } remain allowed.
  const allowedWorker = await launch(t, `
    function f() { return { import: 10, m() { return 1; } }; }
    function* g() { yield { import: 20 }; }
    function syncWrapper() {
      const fn = async () => await { import: 12 };
      return fn();
    }
    const topArrow = async () => await { import: 5 };
    async function multiLineAwait() { return await\n{ import: 3 }; }
    return f().import + g().next().value.import + (await syncWrapper()).import + (await topArrow()).import + (await multiLineAwait()).import;
  `).done;
  assert.equal(allowedWorker.state, 'ok', JSON.stringify(allowedWorker.error));
  assert.equal(allowedWorker.returned, 50);

  const allowedEsm = compileSingleFileEsm(`
    export function f() { return { import: 10 }; }
    export function* g() { yield { import: 20 }; }
    export const fn = async () => await { import: 12 };
    export async function run() {
      return f().import + g().next().value.import + (await fn()).import;
    }
  `, 'asi-obj-ok');
  assert.equal(await new Function(`return ${allowedEsm};`)().run(), 42);
});

test('R4F-A repro 2: compileSingleFileEsm collision-free defaultBinding & complete canAsiEndVarInit', async () => {
  const assertValidModule = (code) => acornParse(code, { ecmaVersion: 'latest', sourceType: 'module' });

  // Collision-free defaultBinding when user code defines __default__ or __ovo_default__.
  const modDefaultShadow = 'const __default__ = 42; export default __default__ + 1;';
  assertValidModule(modDefaultShadow);
  const exports1 = new Function(`return ${compileSingleFileEsm(modDefaultShadow, 'default-collision')};`)();
  assert.equal(exports1.default, 43);

  const modOvoShadow = 'const __ovo_default__ = 40; const __default__ = 2; export default __ovo_default__ + __default__;';
  assertValidModule(modOvoShadow);
  const exports2 = new Function(`return ${compileSingleFileEsm(modOvoShadow, 'ovo-default-collision')};`)();
  assert.equal(exports2.default, 42);

  const modOvoFn = 'const __ovo_default__ = 10; export default function() { return __ovo_default__ + 5; }';
  assertValidModule(modOvoFn);
  const exports3 = new Function(`return ${compileSingleFileEsm(modOvoFn, 'ovo-default-fn')};`)();
  assert.equal(exports3.default(), 15);

  const modOvoClass = 'const __ovo_default__ = 7; export default class { value() { return __ovo_default__; } }';
  assertValidModule(modOvoClass);
  const exports4 = new Function(`return ${compileSingleFileEsm(modOvoClass, 'ovo-default-class')};`)();
  assert.equal(new exports4.default().value(), 7);

  // canAsiEndVarInit: non-terminating prefix/relational prev keywords & literal cur tokens + binary ops across newlines.
  const asiEdgeSrc = `
    function Box(v) { this.v = v; }
    class Base {}
    const obj = { k: 1 };
    const o = { p: 1 };
    export var a1 = new
    Box(1), b1 = 2;
    export var a2 = typeof
    obj, b2 = 3;
    export var a3 = void
    0, b3 = 4;
    export var a4 = delete
    o.p, b4 = 5;
    export var a5 = class extends
    Base {}, b5 = 6;
    export var a6 = 1
    + 2, b6 = 7;
    export var a7 = 1
    instanceof Number, b7 = 8;
    let notExpStr = 0, notExpNum = 0;
    export var c1 = 1
    'str', notExpStr = 99;
    export var c2 = 1
    42, notExpNum = 99;
    export var d1 = 1
    / 2, b8 = 9;
  `;
  assertValidModule(asiEdgeSrc);
  const asiExports = new Function(`return ${compileSingleFileEsm(asiEdgeSrc, 'asi-var-init')};`)();
  assert.equal(asiExports.a1.v, 1);
  assert.equal(asiExports.b1, 2);
  assert.equal(asiExports.a2, 'object');
  assert.equal(asiExports.b2, 3);
  assert.equal(asiExports.a3, undefined);
  assert.equal(asiExports.b3, 4);
  assert.equal(asiExports.a4, true);
  assert.equal(asiExports.b4, 5);
  assert.equal(typeof asiExports.a5, 'function');
  assert.equal(asiExports.b5, 6);
  assert.equal(asiExports.a6, 3);
  assert.equal(asiExports.b6, 7);
  assert.equal(asiExports.a7, false);
  assert.equal(asiExports.b7, 8);
  assert.equal(asiExports.c1, 1);
  assert.equal(asiExports.c2, 1);
  assert.equal(asiExports.d1, 0.5);
  assert.equal(asiExports.b8, 9);
  assert.equal('notExpStr' in asiExports, false);
  assert.equal('notExpNum' in asiExports, false);

  const taggedTplSrc = "export var c3 = String.raw\n`tpl`, expAfterTaggedTpl = 99;";
  assertValidModule(taggedTplSrc);
  const taggedTplExports = new Function(`return ${compileSingleFileEsm(taggedTplSrc, 'asi-var-tpl')};`)();
  assert.equal(taggedTplExports.c3, 'tpl');
  assert.equal(taggedTplExports.expAfterTaggedTpl, 99);
});

test('R4F-A repro 3: resolveSafeOverrideStat bounded chunked read across 16KiB UTF-8 boundaries and dir pinning', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-ovo-r4fa-ovr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const header = 'export async function run() { return "utf8-ok"; }\n// ';
  const padUtf8 = Math.floor((256 * 1024 - Buffer.byteLength(header, 'utf8')) / 3);
  const rem = 256 * 1024 - Buffer.byteLength(header, 'utf8') - padUtf8 * 3;
  const exactContent = header + '汉'.repeat(padUtf8) + 'a'.repeat(rem);
  assert.equal(Buffer.byteLength(exactContent, 'utf8'), 256 * 1024);
  writeFileSync(join(dir, 'survey.js'), exactContent, 'utf8');

  const rt = loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  assert.equal(rt.preloadTrusted, false);
  assert.deepEqual(rt.overridesApplied, ['survey']);

  writeFileSync(join(dir, 'survey.js'), exactContent + 'x', 'utf8');
  assert.throws(
    () => loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' }),
    { code: 'BAD_ARGUMENT', message: /max size/i }
  );
});

test('R5F-A repro 1: class * multiplication, nested ()/[] bypasses & strict method/field split in worker-entry and compileSingleFileEsm', async (t) => {
  const assertValidScript = (code) => acornParse(`(async function () {\n"use strict";\n${code}\n})`, { ecmaVersion: 'latest', sourceType: 'script' });
  const assertValidModule = (code) => acornParse(code, { ecmaVersion: 'latest', sourceType: 'module' });

  const bypassSnippets = [
    "class C { x = 2 * import\n('node:fs') }",
    "class C { x = 2 * require\n('node:fs') }",
    "class C { [2 * import\n('node:fs')]() {} }",
    "class C { [2 * require\n('node:fs')]() {} }",
    "class C { x = (import\n('node:fs')) }",
    "class C { m(a = import\n('node:fs')) {} }",
    "const C = class { x = 2 * import\n('node:fs') }",
    "const obj = { [2 * import\n('node:fs')]() {} }",
    "const obj = { a: (import\n('node:fs')) }",
    "class C { x = 1\n*import('node:fs') }",
    "class C { x = 1\nimport\n('node:fs') }",
    "class C { x = 1\nimport\n.meta }",
    "class C { x = 1\nimport\n?.('node:fs') }",
    "class C { x = 1\nimport\n`node:fs` }",
    "class C { x = 2 * import('node:fs') {} }",
    "class C { static import = 2\n*import('node:fs') }",
  ];

  for (const snippet of bypassSnippets) {
    const res = await launch(t, snippet).done;
    assert.equal(res.state, 'error', `worker-entry must reject class/nested bypass: ${snippet}`);
    assert.match(res.error?.message ?? '', /Module imports|require/, `Expected Module imports/require error in worker for ${snippet}, got: ${res.error?.message}`);

    const modSrc = `${snippet}\nexport async function run() { return 1; }`;
    assert.throws(
      () => compileSingleFileEsm(modSrc, 'class-bypass'),
      { code: 'BAD_ARGUMENT' },
      `compileSingleFileEsm must reject class/nested bypass: ${snippet}`
    );
  }

  // Valid class fields/methods named import/require must keep passing in both worker-entry and compileSingleFileEsm.
  const validClassScript = `
    class C {
      import = 1;
      static import = 2;
      *import() { yield 3; }
      static async *require() { yield 4; }
      get import() { return 5; }
      async import() { return 6; }
      import
      other = 3;
    }
    class C1 {
      import = 1;
      get prop() { return this.import; }
    }
    class C2 {
      import = 10;
      static import = 20;
      static *require() { yield 30; }
    }
    class C3 {
      *import() { yield 7; }
    }
    class C4 {
      async import() { return 8; }
    }
    class C5 {
      import
      other = 9;
    }
    class C6 {
      get import() { return 5; }
    }
    class C7 {
      set import(v) { this.v = v; }
    }
    const c7 = new C7();
    c7.import = 40;
    return {
      cHasImport: Object.hasOwn(new C(), 'import'),
      cStaticImport: C.import,
      cStaticRequire: (await C.require().next()).value,
      cOther: new C().other,
      c1Import: new C1().prop,
      c2Import: new C2().import,
      c2StaticImport: C2.import,
      c2StaticRequire: C2.require().next().value,
      c3Gen: new C3().import().next().value,
      c4Async: await new C4().import(),
      c5Other: new C5().other,
      c5HasImport: Object.hasOwn(new C5(), 'import'),
      c6Get: new C6().import,
      c7V: c7.v,
    };
  `;
  assertValidScript(validClassScript);
  const validWorkerRes = await launch(t, validClassScript).done;
  assert.equal(validWorkerRes.state, 'ok', JSON.stringify(validWorkerRes.error));
  assert.deepEqual(validWorkerRes.returned, {
    cHasImport: true,
    cStaticImport: 2,
    cStaticRequire: 4,
    cOther: 3,
    c1Import: 1,
    c2Import: 10,
    c2StaticImport: 20,
    c2StaticRequire: 30,
    c3Gen: 7,
    c4Async: 8,
    c5Other: 9,
    c5HasImport: true,
    c6Get: 5,
    c7V: 40,
  });

  const validClassModule = `
    export class C {
      import = 1;
      static import = 2;
      *import() { yield 3; }
      static async *require() { yield 4; }
      get import() { return 5; }
      async import() { return 6; }
      import
      other = 3;
    }
    export class C1 {
      import = 1;
    }
    export async function run() {
      const c = new C();
      const seq = await C.require().next();
      return { hasImp: Object.hasOwn(c, 'import'), imp1: new C1().import, simp: C.import, seq: seq.value, other: c.other };
    }
  `;
  assertValidModule(validClassModule);
  const compiledClassMod = compileSingleFileEsm(validClassModule, 'valid-class');
  const classModExports = new Function(`return ${compiledClassMod};`)();
  assert.deepEqual(await classModExports.run(), { hasImp: true, imp1: 1, simp: 2, seq: 4, other: 3 });
});

test('R5F-A repro 2: tagged template continuation across newlines in export var and concise async arrows', async (t) => {
  const assertValidScript = (code) => acornParse(`(async function () {\n"use strict";\n${code}\n})`, { ecmaVersion: 'latest', sourceType: 'script' });
  const assertValidModule = (code) => acornParse(code, { ecmaVersion: 'latest', sourceType: 'module' });

  const modSrc = "export var first = String.raw\n`hello`, second = 2;\nexport var third = String.raw\n`a${1}b`, fourth = 4;";
  assertValidModule(modSrc);
  const compiled = compileSingleFileEsm(modSrc, 'tagged-tpl-export');
  const exportsObj = new Function(`return ${compiled};`)();
  assert.equal(exportsObj.first, 'hello');
  assert.equal(exportsObj.second, 2);
  assert.equal(exportsObj.third, 'a1b');
  assert.equal(exportsObj.fourth, 4);

  // In worker-entry canAsiEndExpr, a tagged template across newline must NOT prematurely terminate a concise async arrow.
  const workerScript = `
    const fn = async () => String.raw\n\`tpl:\` + (await { import: 7 }).import;
    return await fn();
  `;
  assertValidScript(workerScript);
  const workerRes = await launch(t, workerScript).done;
  assert.equal(workerRes.state, 'ok', JSON.stringify(workerRes.error));
  assert.equal(workerRes.returned, 'tpl:7');
});

test('R5F-A repro 3: override containment (../junction/symlink/O_NOFOLLOW) and dev/ino verification', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gemini-ovo-r5fa-ovr-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ovrDir = join(root, 'ovr');
  const outsideDir = join(root, 'outside');
  mkdirSync(ovrDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const outsideFile = join(outsideDir, 'evil.js');
  writeFileSync(outsideFile, 'export async function run() { return "escaped"; }\n', 'utf8');

  // 1. Disallow traversal playbook IDs containing '..' or path separators.
  assert.throws(
    () => loadPlaybookRuntime({ overrideDir: ovrDir, playbook: '../outside/evil' }),
    { code: 'BAD_ARGUMENT', message: /Unknown or disallowed playbook/i }
  );

  // 2. Reject outside escape via file symlink (if permitted) and directory junction/symlink.
  const symlinkCandidate = join(ovrDir, 'survey.js');
  let fileLinked = false;
  try {
    symlinkSync(outsideFile, symlinkCandidate, 'file');
    fileLinked = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (fileLinked) {
    assert.throws(
      () => loadPlaybookRuntime({ overrideDir: ovrDir, playbook: 'survey' }),
      { code: 'BAD_ARGUMENT', message: /Unsafe override/i }
    );
    unlinkSync(symlinkCandidate);
  }

  const junctionCandidate = join(ovrDir, 'travel.js');
  let dirLinked = false;
  try {
    symlinkSync(outsideDir, junctionCandidate, process.platform === 'win32' ? 'junction' : 'dir');
    dirLinked = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (dirLinked) {
    assert.throws(
      () => loadPlaybookRuntime({ overrideDir: ovrDir, playbook: 'travel' }),
      { code: 'BAD_ARGUMENT', message: /Unsafe override/i }
    );
    rmSync(junctionCandidate, { recursive: true, force: true });
  }

  // 3. On POSIX (where O_NOFOLLOW is defined), even an in-dir symlink must fail openSync atomically.
  const inDirTarget = join(ovrDir, 'helpers.js');
  writeFileSync(inDirTarget, 'export function createHelpers() { return {}; }\n', 'utf8');
  const inDirLink = join(ovrDir, 'survey.js');
  let inDirLinked = false;
  try {
    symlinkSync(inDirTarget, inDirLink, 'file');
    inDirLinked = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (inDirLinked) {
    if (process.platform !== 'win32') {
      assert.throws(
        () => loadPlaybookRuntime({ overrideDir: ovrDir, playbook: 'survey' }),
        { code: 'BAD_ARGUMENT' }
      );
    }
    unlinkSync(inDirLink);
  }
  unlinkSync(inDirTarget);

  // 4. Verify dev/ino + hash verification catches in-place replacement even if mtime is forged back.
  const surveyPath = join(ovrDir, 'survey.js');
  writeFileSync(surveyPath, 'export const META = { id: "survey" }; export async function run() { return "v1"; }\n', 'utf8');
  const st1 = statSync(surveyPath);
  assert.ok(typeof st1.dev === 'number' && typeof st1.ino === 'number');
  const rt1 = loadPlaybookRuntime({ overrideDir: ovrDir, playbook: 'survey' });
  assert.deepEqual(rt1.overridesApplied, ['survey']);

  unlinkSync(surveyPath);
  writeFileSync(surveyPath, 'export const META = { id: "survey" }; export async function run() { return "v2"; }\n', 'utf8');
  utimesSync(surveyPath, st1.atime, st1.mtime);
  const rt2 = loadPlaybookRuntime({ overrideDir: ovrDir, playbook: 'survey' });
  assert.deepEqual(rt2.overridesApplied, ['survey']);
  const runner = new ScriptRunner({ wallMs: 4000, overrideDir: ovrDir });
  t.after(() => runner.close());
  const runRes = await runner.run({ playbook: 'survey', params: {} }, () => ({}));
  assert.equal(runRes.state, 'ok', JSON.stringify(runRes.error));
  assert.equal(runRes.returned, 'v2');
});

test('R6F-A repro: generator methods after unterminated class fields while rejecting binary * import smuggling', async (t) => {
  const assertValidScript = (code) => acornParse(`(async function () {\n"use strict";\n${code}\n})`, { ecmaVersion: 'latest', sourceType: 'script' });
  const assertValidModule = (code) => acornParse(code, { ecmaVersion: 'latest', sourceType: 'module' });

  const validModSrc = `export class C {
  marker
  *import() { yield 2; }
  marker2
  *require() { yield 3; }
}
export class C2 {
  #priv
  *import() { yield 4; }
  ['k']
  *require() { yield 5; }
}`;
  assertValidModule(validModSrc);
  const compiled = compileSingleFileEsm(validModSrc, 'gen-after-unterminated-field');
  const { C, C2 } = new Function(`return ${compiled};`)();
  assert.deepEqual([...new C().import()], [2]);
  assert.deepEqual([...new C().require()], [3]);
  assert.deepEqual([...new C2().import()], [4]);
  assert.deepEqual([...new C2().require()], [5]);

  const validWorkerSrc = `
    class C {
      marker
      *import() { yield 2; }
      marker2
      *require() { yield 3; }
    }
    class C2 {
      #priv
      *import() { yield 4; }
      ['k']
      *require() { yield 5; }
    }
    const c = new C();
    const c2 = new C2();
    return {
      imp: [...c.import()],
      req: [...c.require()],
      hasMarker: Object.hasOwn(c, 'marker'),
      hasMarker2: Object.hasOwn(c, 'marker2'),
      imp2: [...c2.import()],
      req2: [...c2.require()],
    };
  `;
  assertValidScript(validWorkerSrc);
  const engine = new ChildProcessEngine();
  const runner = new ScriptRunner({ wallMs: 4000, engine, overrideDir: null });
  t.after(async () => { await runner.close(); await engine.close(); });
  const workerRes = await runner.run(validWorkerSrc, () => ({}));
  assert.equal(workerRes.state, 'ok', JSON.stringify(workerRes.error));
  assert.deepEqual(workerRes.returned, {
    imp: [2],
    req: [3],
    hasMarker: true,
    hasMarker2: true,
    imp2: [4],
    req2: [5],
  });

  const rejectedSnippets = [
    "class C { x = 2\n* import\n('node:fs') }",
    "class C { x = 2\n*\nimport\n('node:fs') }",
    "class C { x = 2 * import\n('node:fs') }",
    "class C { [2 * import\n('node:fs')]() {} }",
    "class C { x = 2 * import() {} }",
  ];
  for (const snippet of rejectedSnippets) {
    if (!snippet.endsWith('import() {} }')) {
      assertValidScript(snippet);
      assertValidModule(`${snippet}\nexport async function run() { return 1; }`);
    }
    assert.throws(
      () => compileSingleFileEsm(`${snippet}\nexport async function run() { return 1; }`, 'star-bypass'),
      { code: 'BAD_ARGUMENT' },
      `compileSingleFileEsm must reject: ${snippet}`
    );
    const res = await runner.run(snippet, () => ({}));
    assert.equal(res.state, 'error', `ChildProcessEngine must reject: ${snippet}`);
    assert.match(res.error?.message ?? '', /Module imports|require/, `Unexpected error for ${snippet}: ${res.error?.message}`);
  }
});

test('compact preload preserves ASI, token boundaries and frozen export semantics', () => {
  const source = `
    export function noValue() {
      return /* ASI survives removing this comment.
      */
      (1 + 2)
    }
    export const result = [1 .toString(), /x/ instanceof RegExp, 4 / /xx/.source.length, 1 + +2];
    export const omitted = undefined;
    export const __proto__ = 'ordinary export';
  `;
  const execute = (text, compactLayout) => new Function(`return ${compileSingleFileEsm(text, 'layout', { compactLayout })};`)();
  for (const text of [source, source+'\nexport { result as alias };']) {
    const compact = execute(text, true), original = execute(text, false);
    assert.deepEqual(compact.result, original.result);
    assert.equal(compact.noValue(), undefined);
    assert.deepEqual(Object.keys(compact), Object.keys(original));
    assert.equal(compact.__proto__, 'ordinary export');
    assert.equal(Object.getPrototypeOf(compact), null);
    assert.ok(Object.isFrozen(compact));
  }
});

test('Stream P: sustain single-book preload is <= 115KB UTF-8 while all/gather/barrel keep mining helpers and override safety', async (t) => {
  const sustainRt = loadPlaybookRuntime({ playbook: 'sustain', overrideDir: null });
  assert.equal(sustainRt.mode, 'single');
  assert.equal(sustainRt.preloadTrusted, true);
  const sustainBytes = Buffer.byteLength(sustainRt.preloadCode, 'utf8');
  assert.ok(sustainBytes <= 115_000, `Expected sustain preload <= 115,000 B UTF-8, got ${sustainBytes} B`);

  const gatherRt = loadPlaybookRuntime({ playbook: 'gather', overrideDir: null });
  assert.equal(gatherRt.mode, 'single');
  const allRt = loadPlaybookRuntime({ overrideDir: null, mode: 'all' });
  assert.equal(allRt.mode, 'all');

  const pbIndex = await import('../../dist/runner/playbooks/index.js');
  for (const sym of ['HELPER_META', 'createHelpers', 'getCatalog', 'decodeBox', 'findPeelChain', 'findReachableAir', 'isSafeToBreak']) {
    assert.ok(pbIndex[sym] !== undefined, `Expected playbooks/index.js export ${sym}`);
  }

  const runner = new ScriptRunner({ wallMs: 5000, overrideDir: null });
  t.after(() => runner.close());

  const customAll = await runner.run({
    includePlaybooks: true,
    code: `return {
      hasDecodeBox: typeof lib.helpers.decodeBox,
      hasPeel: typeof lib.helpers.findPeelChain,
      hasAir: typeof lib.helpers.findReachableAir,
      hasSafe: typeof lib.helpers.isSafeToBreak,
      hasEnsureTable: typeof lib.helpers.ensureCraftingTable,
      hasSweepDrops: typeof lib.helpers.sweepDrops,
    };`,
  }, () => ({}));
  assert.equal(customAll.state, 'ok', JSON.stringify(customAll.error));
  assert.deepEqual(customAll.returned, {
    hasDecodeBox: 'function',
    hasPeel: 'function',
    hasAir: 'function',
    hasSafe: 'function',
    hasEnsureTable: 'function',
    hasSweepDrops: 'function',
  });

  const ovrDir = mkdtempSync(join(tmpdir(), 'gemini-ovo-streamp-ovr-'));
  t.after(() => rmSync(ovrDir, { recursive: true, force: true }));
  writeFileSync(join(ovrDir, 'sustain.js'), 'export const META = { id: "sustain" }; export async function run() { return { status: "ok", tag: "ovr" }; }\n', 'utf8');
  const ovrRt = loadPlaybookRuntime({ playbook: 'sustain', overrideDir: ovrDir });
  assert.equal(ovrRt.preloadTrusted, false);
  assert.equal(ovrRt.mode, 'all');
});
