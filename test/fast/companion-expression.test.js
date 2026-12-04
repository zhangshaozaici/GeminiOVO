import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { DaemonCore } from '../../dist/daemon/index.js';
import { CommandPolicy, OwnerRegistry } from '../../dist/policy/index.js';

const pos=(x,y=64,z=0)=>({x,y,z});
const flush=()=>new Promise(setImmediate);

async function companion(t,options={}) {
  let now=100_000;
  const body=new FakeBodyAdapter({ position:pos(0) });
  body.entities=[{ id:5, type:'player', name:'Alex', pos:pos(2) }];
  const core=new DaemonCore({ body,owners:new OwnerRegistry({ owners:['Alex'] }),
    commandPolicy:new CommandPolicy({ clock:()=>now }),...options });
  core.ownerChat.clock=()=>now;
  t.after(()=>core.close());
  await core.call('connect',{ profile:'local' });
  return { core,body,tick:(ms=18_000)=>{ now+=ms; },
    environment:evt=>body.emit('environment',{ epoch:core.epoch,...evt }) };
}

test('post-combat sends after releasing the lease, with self credit or neutral death evidence',async t=>{
  const { core,body,tick }=await companion(t);
  let result={ target:'zombie',killed:true,killCredit:'self',status:'ok',effects:'confirmed' };
  body.execute=async()=>result;
  const send=body.chat.bind(body);
  body.chat=line=>{
    assert.equal(core.arbiter.lease,null,'speech must follow combat lease release');
    return send(line);
  };
  const fight=(targetId,silent=false)=>core.runReflex({
    id:'mc.attack',args:{ target:'zombie' },tier:AUTONOMY_TIERS.COMBAT_DEFENSE,
    epoch:core.epoch,stopGeneration:core.stopLatch.stopGeneration,targetId,silent,
  });
  await fight(1);
  assert.match(body.chatLines[0],/解决.*僵尸/);
  tick(); await fight(1);
  assert.equal(body.chatLines.length,1,'same combat episode');
  result={ ...result,killCredit:'unknown' };
  await fight(2);
  assert.match(body.chatLines.at(-1),/僵尸.*倒下/);
  assert.doesNotMatch(body.chatLines.at(-1),/我.*(?:解决|击杀)/);
  tick(); await fight(3,true);
  result={ ...result,effects:'unknown' };
  await fight(4);
  assert.equal(body.chatLines.length,2,'silent and unconfirmed outcomes stay quiet');
  result={ status:'ok',effects:'confirmed',vitalOutcome:'escaped' };
  await core.runReflex({ id:'mc.move',args:{to:pos(1),route:'safe'},hazard:'drowning',safeOnly:true,
    epoch:core.epoch,stopGeneration:core.stopLatch.stopGeneration,tier:AUTONOMY_TIERS.VITAL_ESCAPE });
  assert.match(body.chatLines.at(-1),/喘.*气/);
});

test('a bound offer, matching self-collect and slot gain are all necessary to thank',async t=>{
  const { core,body,tick }=await companion(t);
  const packet=(type,fields)=>body.emit('drop',{ type,epoch:core.epoch,...fields });
  const spawn=(id,item,count=1)=>packet('spawn',{ drop:{ id,item,count,pos:pos(2),spawnSeq:id } });
  const collect=(id,item,self=true,count=1)=>packet('collect',{ entityId:id,self,item,count,inventorySeq:body.invSeq });
  const gain=(item,count=1)=>{
    body.inventory[item]=(body.inventory[item] ?? 0)+count;
    body.emit('serverInventory',{ epoch:core.epoch,seq:++body.invSeq });
  };
  body.playerChat('Alex','给你丢了2个钻石。');
  tick(650); spawn(10,'diamond',2); collect(10,'diamond',true,2);
  await flush();
  assert.deepEqual(body.chatLines,[],'collect without a slot gain is not acquisition');
  gain('diamond',2); await flush();
  assert.equal(body.chatLines.length,1);
  assert.match(body.chatLines[0],/谢谢.*钻石/);

  tick(); body.playerChat('Steve','给你丢了1个绿宝石。');
  spawn(11,'emerald'); gain('emerald'); collect(11,'emerald'); await flush();
  assert.match(body.chatLines.at(-1),/捡到.*绿宝石/,'inventory-first and unbound chat are not a gift');

  tick(); body.playerChat('Alex','我丢了1个盾牌给你。');
  tick(650); spawn(12,'shield'); collect(12,'shield',false); gain('shield'); await flush();
  assert.equal(body.chatLines.length,2,'another player collected the offered entity');
  spawn(20,'shield'); collect(20,'shield'); gain('shield'); await flush();
  const pickup=body.chatLines.at(-1);
  assert.match(pickup,/捡到.*盾牌|盾牌.*捡到/,'an offer used by someone else cannot credit a later drop');

  tick(); body.playerChat('Alex','给你丢了1个盾牌。');
  tick(650); spawn(13,'shield'); collect(13,'shield',true,2); gain('shield',2); await flush();
  assert.match(body.chatLines.at(-1),/捡到.*盾牌|盾牌.*捡到/);
  assert.doesNotMatch(body.chatLines.at(-1),/谢谢|你给|你说/,'quantity mismatch never attributes a donor');
  assert.notEqual(body.chatLines.at(-1),pickup,'consecutive pickups of the same item use different lines');
});

test('existing observations report visible discoveries, never inventory gains or occluded ore',async t=>{
  const { core,body,tick,environment }=await companion(t);
  const ore=pos(3,65), animal={ id:40,name:'cow',type:'animal',category:'passive',pos:pos(3,64,2),height:1.4 };
  body.setBlock(ore,'diamond_ore');
  body.setBlock(pos(1,65),'stone');
  const find=async (id,kind,name)=>{
    const args={ kind,name,radius:8 };
    const receipt=await core.call('run_script',{ request_id:id,code:`return await mc.find(${JSON.stringify(args)});` });
    core.ownerChat.handleObservation('mc.find',args,receipt.returned);
    await flush();
    return receipt;
  };
  await find('covered','blocks','diamond_ore');
  assert.deepEqual(body.chatLines,[]);
  body.setBlock(pos(1,65),'air');
  environment({ type:'biome',biome:'plains',pos:pos(0) });
  const seen=await find('seen','blocks','diamond_ore');
  assert.equal(seen.state,'ok');
  assert.match(body.chatLines[0],/钻石矿/);
  assert.doesNotMatch(body.chatLines[0],/(?:挖|捡|拿)到(?:了|手)/);
  tick(); await find('same-vein','blocks','diamond_ore');
  assert.equal(body.chatLines.length,1);
  body.entities.push(animal);
  await find('cow','entities','cow');
  assert.equal(body.chatLines.length,1,'a routine cow is not a discovery worth interrupting for');
  tick(); environment({ type:'biome',biome:'cherry_grove',pos:pos(20) }); await flush();
  assert.match(body.chatLines.at(-1),/樱花林/);
});

test('tactical speech needs a new visible rare episode and never interrupts a reflex',async t=>{
  const { core,body,tick }=await companion(t);
  const transition=(prev,next)=>core.ownerChat.handleTacticalTransition(prev,next);
  const ore=(state,block='diamond_ore')=>({ targets:[{ block,pos:pos(3,65),state }] });
  transition(null,ore('indexed')); await flush();
  transition(ore('indexed'),ore('occluded')); await flush();
  transition(ore('occluded'),ore('exposed')); await flush();
  assert.deepEqual(body.chatLines,[]);
  transition(ore('exposed'),ore('visible')); await flush();
  assert.match(body.chatLines[0],/钻石矿/);
  tick();
  transition(ore('visible'),ore('visible'));
  transition(null,ore('visible'));
  await flush();
  assert.equal(body.chatLines.length,1,'repeated scans and cells cannot restart an ore episode');

  const creeper=(id,state='visible',fusing=true)=>({ threats:{ visibleFusingCreeper:{ id,state,fusing } } });
  transition(creeper(20,'indexed'),creeper(20,'occluded'));
  transition(creeper(20,'occluded'),creeper(20,'visible',false));
  await flush();
  assert.equal(body.chatLines.length,1,'an unlit or occluded creeper is not a visible fuse');
  const lease=core.arbiter.acquire('reflex',core.epoch,AUTONOMY_TIERS.VITAL_ESCAPE,{action:'mc.move'});
  transition(creeper(20,'visible',false),creeper(20));
  await flush();
  assert.equal(body.chatLines.length,1);
  assert.equal(core.arbiter.lease,lease);
  assert.deepEqual(body.expressions,[]);
  core.arbiter.release(lease);
  transition(creeper(20),creeper(20)); await flush();
  assert.equal(body.chatLines.length,1,'a missed cue is not replayed after the reflex');
  transition(creeper(20),creeper(21)); await flush();
  assert.match(body.chatLines.at(-1),/苦力怕.*(?:冒火花|引信)/);
  tick();
  transition(null,{ ...ore('visible','ancient_debris'),silent:true }); await flush();
  assert.equal(body.chatLines.length,2);
  transition(null,{ targets:[{ block:'ancient_debris',pos:pos(9,65),state:'visible' }] }); await flush();
  assert.match(body.chatLines.at(-1),/远古残骸/);
});

test('manual say shares the 600ms wire floor but does not restart ambient cooldown', async t => {
  const { core, body, tick } = await companion(t);
  const say = (text) => core.call('say', { text, request_id: text });
  const sight = id => ({ threats: { visibleFusingCreeper: { id, fusing: true, state: 'visible' } } });
  core.ownerChat.handleTacticalTransition(null, sight(1));
  await flush();
  assert.match(body.chatLines[0], /苦力怕/);

  tick(17_900);
  assert.deepEqual(await say('Manual reply'), { sent: true });
  await assert.rejects(async () => say('Too soon'), { code: 'LIMIT_EXCEEDED' });
  tick(599);
  assert.equal(core.ownerChat.canNarrate(), false);
  tick(1);
  core.ownerChat.handleTacticalTransition(sight(1), sight(2));
  await flush();
  assert.equal(body.chatLines.length, 3);
  assert.match(body.chatLines[2], /苦力怕/);
});

test('a body tactical frame reports newly visible ore through the daemon',async t=>{
  const { core,body }=await companion(t);
  const ore=pos(3,65), cover=pos(1,65);
  body.setBlock(ore,'diamond_ore');
  body.setBlock(cover,'stone');
  const target=()=>body.tacticalFrame().targets.find(entry=>entry.block==='diamond_ore');
  assert.ok(target());
  assert.notEqual(target().state,'visible');
  const execute=body.execute.bind(body);
  body.execute=(...args)=>{ body.setBlock(cover,'air'); return execute(...args); };
  const receipt=await core.call('run_script',{ request_id:'rare-frame-transition',code:'return mc.observe({what:"state"});' });
  assert.equal(receipt.state,'ok');
  assert.equal(target().state,'visible');
  assert.equal(body.chatLines.length,1);
  assert.match(body.chatLines[0],/钻石矿/);
});

test('one fresh fact wins: owner reply, then action, then weather; expired facts never replay',async t=>{
  const { core,body,tick,environment }=await companion(t);
  environment({ type:'weather',weather:'rain',prev:'clear' });
  core.ownerChat.handlePostCombat({ target:'zombie',killed:true,killCredit:'self',episode:1 });
  await flush();
  assert.match(body.chatLines[0],/僵尸/);
  tick(17_999);
  environment({ type:'weather',weather:'clear',prev:'rain' }); await flush();
  assert.equal(body.chatLines.length,1);
  tick(1);
  environment({ type:'weather',weather:'thunder',prev:'clear' });
  body.playerChat('Alex','在吗？');
  await flush();
  assert.equal(body.chatLines.length,2);
  assert.match(body.chatLines[1],/在呢/);
  tick();
  environment({ type:'dayPhase',dayPhase:'dusk',prev:'day' });
  tick(3_000); await flush();
  assert.equal(body.chatLines.length,2);
  environment({ type:'dayPhase',dayPhase:'night',prev:'dusk' }); await flush();
  assert.equal(body.chatLines.length,2,'dusk/night share one episode');
  environment({ type:'weather',weather:'clear',prev:'thunder' }); await flush();
  assert.match(body.chatLines.at(-1),/雨停|放晴/);
});

test('100 ordinary sightings stay quiet; a named playbook can talk and a silent step cannot',async t=>{
  const runner={ start(source,rpc){
    const dispatch=source.dispatch ?? rpc;
    const done=Promise.resolve().then(async()=>{
      const narration=await dispatch('mc.say',{ text:'手上有准信了。' });
      return { state:'ok',effects:'confirmed',
        returned:{ status:'ok',kind:'blocks',candidates:[],count:0,narration } };
    });
    return { done,stop:()=>done };
  } };
  const { core,body,tick,environment }=await companion(t,{ runner });
  const stone=pos(3,65,1), iron=pos(3,65);
  body.setBlock(stone,'stone');
  body.setBlock(iron,'iron_ore');
  for (let i=0;i<100;i++) {
    core.ownerChat.handleObservation('mc.find',{ kind:'blocks' },[
      { block:'stone',pos:stone },{ block:'iron_ore',pos:iron },
    ]);
    await flush();
    tick(700);
  }
  assert.deepEqual(body.chatLines,[]);
  const survey=request_id=>core.call('run_script',{ request_id,playbook:'survey' });
  const first=await survey('narrated');
  assert.equal(first.returned.narration.sent,true);
  tick(700);
  environment({ type:'weather',weather:'rain',prev:'clear' }); await flush();
  assert.match(body.chatLines[1],/雨/);
  tick(700);
  const second=await survey('intentional-after-rain');
  assert.equal(second.returned.narration.sent,true,'an ambient line only takes the wire for 600ms');
  tick(700);
  const receipt=await core.call('run_script',{ request_id:'quiet',pipeline:{ op:'start',silent:true,steps:[{ id:'quiet',playbook:'survey' }] } });
  assert.equal(receipt.plan_state,'completed');
  assert.equal(receipt.returned.narration.reason,'silent');
  assert.equal(body.chatLines.length,3);
  assert.equal(body.chatLines.at(-1),'手上有准信了。');
  assert.deepEqual(body.expressions,[]);
});

test('the 600ms wire floor is shared without giving intentional lanes an 18s cooldown',async t=>{
  const { core,body,tick,environment }=await companion(t);
  const { ownerChat }=core;
  const reply=()=>ownerChat.prepareOwnerQuery({ name:'Alex',text:'在吗？' },{ epoch:core.epoch });
  const say=request_id=>core.call('run_script',{ request_id,code:"return mc.say({text:'手上有准信了。'});" });
  environment({ type:'weather',weather:'rain',prev:'clear' });
  await flush();
  assert.match(body.chatLines[0],/雨/);

  tick(599);
  assert.equal(ownerChat.canSpeak({ lane:'playbook' }),false);
  assert.equal((await say('ambient-too-soon')).returned.reason,'rate_limited');
  assert.equal(reply().local_acked,false);
  tick(1);
  assert.equal(ownerChat.canNarrate(),false);
  assert.equal(ownerChat.canSpeak({ lane:'playbook' }),true);
  assert.equal(ownerChat.canSpeak({ lane:'playbook',silent:true }),false);
  assert.equal(reply().local_acked,true,'an owner answer may send at exactly 600ms');

  tick(599);
  assert.equal((await say('owner-too-soon')).returned.reason,'rate_limited','owner send reserves the same policy clock');
  tick(101);
  assert.equal((await say('intentional')).returned.sent,true,'mc.say works at +700ms inside the ambient window');
  assert.equal(reply().local_acked,false,'mc.say in turn gates owner replies');
  assert.equal(body.chatLines.length,3);
});

test('explicit owner/playbook speech clears queued ambient without extending its cooldown',async t=>{
  const { core,body,tick,environment }=await companion(t,{ ownerAckCooldownMs:2100 });
  const { ownerChat }=core;
  environment({ type:'weather',weather:'rain',prev:'clear' }); await flush();
  tick(700);
  ownerChat.prepareOwnerQuery({ name:'Alex',text:'在吗？' },{ epoch:core.epoch });
  tick(600);
  assert.equal(ownerChat.canSpeak({ lane:'owner' }),false,'explicit owner acknowledgement cooldown');
  assert.equal(ownerChat.canSpeak({ lane:'playbook' }),true);
  tick(16_700);
  environment({ type:'weather',weather:'clear',prev:'rain' });
  assert.equal(ownerChat.canSpeak({ lane:'playbook' }),true,'a queued ambient line cannot block a playbook');
  core.commandPolicy.dispatchPlainChat('这一步有准信啦。',line=>body.chat(line));
  ownerChat.recordSpeech({ lane:'playbook' });
  await flush();
  assert.equal(body.chatLines.length,3,'playbook wins over the queued weather line');
  tick(600);
  assert.equal(ownerChat.canNarrate(),true,'intentional speech does not reset the ambient clock');
});

test('failed local sends clear pending acks and leave the wire available',async t=>{
  const { core,body }=await companion(t);
  const send=body.chat.bind(body);
  body.chat=()=>Promise.reject(new Error('test chat send failed'));
  body.playerChat('Alex','在吗？');
  const query=core.events.seq;
  assert.equal(core.events.rows.at(-1).event.local_answer_pending,true);
  await flush();
  assert.equal(core.events.rows.at(-1).event.local_answer_pending,undefined);
  assert.equal(core.events.rows.at(-1).event.local_answered,false);
  body.chat=send;
  assert.equal((await core.call('say',{ request_id:'reply-after-failure',reply_to:query,text:'在这儿。' })).sent,true);
  assert.deepEqual(body.chatLines,['在这儿。']);
});

test('chest facts and purpose questions leave work running; a new directive soft-yields it',async t=>{
  const entered=Promise.withResolvers(), result=Promise.withResolvers();
  const yields=[];
  const runner={ start(){
    const stop=()=>{ result.resolve({ state:'stopped',effects:'confirmed' }); return result.promise; };
    entered.resolve();
    return { done:result.promise, stop, softYield:opts=>{ yields.push(opts); stop(); } };
  } };
  const { core,body,tick }=await companion(t,{ runner });
  const chest=pos(2,64,2);
  body.setBlock(chest,'chest');
  body.setContainer(chest,{ 0:{ name:'iron_ingot',count:12 } });
  const work=core.call('run_script',{ request_id:'ongoing-work',code:'return 1;' });
  await entered.promise;
  const job=core.active;
  let returned=false;
  work.then(()=>{ returned=true; });

  body.playerChat('Alex','箱子里还有多少铁？');
  const answered=core.events.rows.at(-1).event;
  assert.equal(answered.local_answered,true);
  assert.match(answered.local_ack_text,/铁锭 12个/);
  assert.deepEqual(yields,[]);

  tick(700);
  body.playerChat('Alex','为什么要放箱子？');
  const query=core.events.rows.at(-1).event;
  assert.equal(query.local_acked,false);
  assert.equal(query.local_answered,false);
  await flush();
  assert.equal(returned,false,'a passive query does not close the synchronous receipt window');
  assert.equal(core.active,job);
  assert.deepEqual(yields,[]);
  const pending=await core.call('get_events',{ after:answered.seq,wait_s:0 });
  assert.ok(pending.events.some(event=>event.seq===query.seq && event.type==='query'));

  body.playerChat('Alex','先回家');
  const directive=core.events.rows.at(-1).event;
  assert.deepEqual(yields,[{ reason:'owner_query_yield',querySeq:directive.seq }]);
  assert.equal(core.stopLatch.halted,false);
  assert.equal(body.chatLines.length,1);
  assert.equal((await work).owner_query_pending,directive.seq);
  assert.equal((await job.done).reason,'owner_query_yield');
});

test('owner turns, waves and nods cannot take mining aim or a held shield',async t=>{
  const { core,body,environment,tick }=await companion(t);
  for (const [action,tier] of [['mc.dig',AUTONOMY_TIERS.COGNITIVE_TASK],['mc.attack',AUTONOMY_TIERS.COMBAT_DEFENSE]]) {
    const lease=core.arbiter.acquire('busy',core.epoch,tier,{action});
    const facing=[body.yaw,body.pitch];
    body.playerChat('Alex','你在哪？');
    tick();
    environment({ type:'owner_near',player:'Alex',entityId:5,awayMs:90_000 });
    assert.equal(core.ownerChat.triggerMicroExpression('nod'),false);
    await flush();
    assert.deepEqual(body.expressions,[]);
    assert.deepEqual([body.yaw,body.pitch],facing);
    assert.equal(core.arbiter.lease,lease);
    core.arbiter.release(lease);
    tick();
  }
  body.playerChat('Alex','在吗？');
  assert.equal(body.expressions.at(-1).kind,'turn','same gesture is available when the body is idle');
});
