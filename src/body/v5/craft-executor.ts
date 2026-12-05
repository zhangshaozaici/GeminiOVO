import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import type { MineflayerDriverHost } from '../driver-types.js';
import { notSent, uncertain } from '../placement-verifier.js';
import { sendBlockPlace } from '../protocol/input-763.js';
import { Goals } from '../navigation/index.js';
import { cell, distance, key } from '../navigation/terrain.js';
import { STORAGE_SLOTS_END, STORAGE_SLOTS_START, itemVariantKey, simulateCraft } from '../inventory/capacity.js';
import { isHighValueEnchanted } from '../inventory/item-ref.js';
import {
  DIG_CLICK_TIMEOUT,
  abortable,
  abortReason,
  check,
  dispatchInput,
  error,
  inventoryFull,
  isDriverProtectedCell,
  recipeInventory,
  samePoint,
  vec,
  waitForDriverCondition,
  wholeNotSent,
} from '../world/driver-helpers.js';

export const craftExecutorMethods = {
  useInput(bot: any,pos: any,{normal,delta}: Record<string, any>) {
    return sendBlockPlace(bot,{ pos,normal,cursor:delta });
  },
  closeAbandonedPacketWindow(s: any,bot: any,windowId: any) {
    if (windowId==null || typeof bot?._client?.write!=='function') return false;
    const prev=s ? s.closingWindowId : null;
    if (s) s.closingWindowId=windowId;
    try {
      return bot._client.write('close_window',{ windowId })!==false;
    } catch {
      return false;
    } finally {
      if (s) s.closingWindowId=prev;
    }
  },
  closeWindowSafely(s: any,bot: any,win: any) {
    if (!win) return true;
    if (bot?.currentWindow!==win) return false;
    if (typeof win.close!=='function' && typeof bot?.closeWindow!=='function') return false;
    const prev=s ? s.closingWindowId : null;
    const prevTracker=s ? s.closingWindowTracker : null;
    const tracker={ sawWrite:false, failed:false };
    const client=bot?._client;
    const currentWrite=typeof client?.write==='function' ? client.write : null;
    const needsWriteSpy=Boolean(currentWrite && (!s || currentWrite!==s.gatedWrite));
    const spyWrite=needsWriteSpy ? (type: any,data: any,...rest: any[])=>{
      let out;
      try { out=currentWrite.call(client,type,data,...rest); }
      catch (err) {
        if (type==='close_window') { tracker.sawWrite=true; tracker.failed=true; }
        throw err;
      }
      if (type==='close_window') {
        tracker.sawWrite=true;
        if (out===false) tracker.failed=true;
      }
      return out;
    } : null;
    if (s) {
      s.closingWindowId=win.id;
      s.closingWindowTracker=tracker;
    }
    if (spyWrite) client.write=spyWrite;
    try {
      const res=typeof win.close==='function' ? win.close() : bot.closeWindow(win);
      Promise.resolve(res).catch(()=>{});
      return res!==false && !tracker.failed;
    } catch { return false; }
    finally {
      if (spyWrite && client.write===spyWrite) client.write=currentWrite;
      if (s) {
        s.closingWindowId=prev;
        s.closingWindowTracker=prevTracker;
      }
    }
  },
  async withStationInput(this: MineflayerDriverHost, block: any,op: any,run: any,isAllowed=()=>true) {
    const {bot,guard,wait}=op,pos=block.position;
    const preflight=(witness?: any)=>{
      guard();
      if (!isAllowed()) throw notSent(error(E.POLICY_DENIED,'Station use denied by policy.',undefined));
      const live=this.rawBlock(pos);
      const hit=live?.name===block.name && live.stateId===block.stateId && this.workHit('use',pos,bot,{witness});
      if (!hit) throw notSent(error(E.OUT_OF_REACH,'Station is not reachable from the actual stance.',undefined));
      return hit;
    };
    const aim=preflight();
    await wait(dispatchInput(op,()=>bot.lookAt(vec(aim.point),true)));guard();
    preflight(aim);
    // Mineflayer's craft/openFurnace open via activateBlock. Bind that
    // synchronous send to this station, witness and lease for this call only.
    const original=bot.activateBlock;
    const activate=(requested: any)=>{
      if (key(requested.position)!==key(pos)) throw notSent(error(E.POLICY_DENIED,'Station changed before opening.',undefined));
      const hit=preflight(aim);return dispatchInput(op,()=>this.useInput(bot,pos,hit));
    };
    bot.activateBlock=activate;
    const restore=()=>{if(bot.activateBlock===activate)bot.activateBlock=original;};
    let work;
    try {work=Promise.resolve(run());}
    catch(err) {restore();throw err;}
    return wait(work.finally(restore));
  },
  craft(this: MineflayerDriverHost, { item,count,useTable }: Record<string, any>,ctx: any) {
    return this.operation(ctx,async (op: any)=>{
      const {bot,guard,signal,wait,epoch}=op, s=this.session, ledger=this.ledger;
      const id=bot.registry.itemsByName[item]?.id;
      if (id===undefined) throw wholeNotSent(error(E.BAD_ARGUMENT,'Unknown craft item: '+item,undefined));
      const policy=this.navigationPort?.blockPolicy ?? this.blockPolicy;
      const profileName=this.navigationPort?.profile ?? this.profile?.name;
      const canUseTable=(pos: any)=>{
        if (!pos) return false;
        const dim=bot.game?.dimension;
        if (this.isProtectedCell?.(pos,dim)) return false;
        return !policy || policy.checkUse({ worldProfile:profileName,dimension:dim,pos,bufferRadius:1 }).allowed;
      };
      let openedHere: any=null;
      const isOpenTableAt=(pos: any)=>{
        const win=bot.currentWindow;
        if (!win || !/crafting/i.test(String(win.type??'')) || ledger.current?.window!==win) return false;
        if (openedHere?.window===win && openedHere.generation===ledger.windowGeneration && samePoint(openedHere.pos,pos)) return true;
        const opened=s?.lastOpenedContainer;
        return opened?.block==='crafting_table' && opened.windowId===win.id && opened.epoch===epoch &&
          opened.dimension===bot.game?.dimension && opened.generation===ledger.windowGeneration && samePoint(opened.pos,pos);
      };
      const table=useTable ? (await this.findBlocksAsync({ block:'crafting_table',radius:5,limit:64 },op))
        .map((m: any)=>this.rawBlock(m.pos)).find((b: any)=>b?.name==='crafting_table' && (!ctx.table || ['x','y','z'].every(k=>b.position[k]===ctx.table[k])) &&
          canUseTable(b.position) && (bot.currentWindow ? isOpenTableAt(b.position) : this.workHit('use',b.position,bot))) : null;
      if (useTable && bot.currentWindow && !table) throw notSent(error(E.BODY_BUSY,'No matching crafting table window.',undefined));
      const unconfirmed=(message: any,dispatch='sent')=>new ContractError(E.UNCONFIRMED_EFFECT,message,{
        details:{effects:FX.UNKNOWN,dispatch,item},
      });
      let repetition: any=null, batchPin: any=null;
      const reuseOpenTable=(pin: any,run: any)=>{
        // Mineflayer calls activateBlock and registers its window-open waiter
        // synchronously. Give just that waiter the pinned window, not a fake open event.
        const {activateBlock,addListener}=bot;
        const descriptor=Object.getOwnPropertyDescriptor(bot,'addListener');
        let awaiting=false;
        bot.activateBlock=(block: any)=>{
          guard();
          if (bot.currentWindow!==pin.window || !samePoint(block.position,table.position)) {
            pin.blocked=true;
            throw notSent(error(E.BODY_BUSY,'Crafting table window changed before reuse.',undefined));
          }
          awaiting=true;
        };
        bot.addListener=function(this: any, event: any,listener: any) {
          if (!awaiting || event!=='windowOpen') return addListener.call(this,event,listener);
          awaiting=false;
          listener(pin.window);
          return this;
        };
        try { return wait(run()); }
        finally {
          bot.activateBlock=activateBlock;
          if (descriptor) Object.defineProperty(bot,'addListener',descriptor);
          else delete bot.addListener;
        }
      };
      const craft=async(recipe: any,n: any)=>{
        const runCraft=async(pin: any,send: any)=>{
          batchPin=pin;
          if (repetition) {
            const step=repetition;
            step.pin=pin;
            pin.armResult=()=>{
              step.before=outputCount();
              step.output=false;
              step.resultSent=true;
              step.done=Promise.withResolvers();
              pin.armResult=null;
            };
          }
          try { return await send(); }
          finally {
            const changed='Window changed during craft.';
            if (pin.blocked && pin.sent) throw unconfirmed(changed);
            guard();
            if (pin.blocked) throw notSent(error(E.BODY_BUSY,changed,undefined));
          }
        };
        if (!table) {
          if (bot.currentWindow) throw notSent(error(E.BODY_BUSY,'Container window is open during hand craft.',undefined));
          return this.withPinnedWindowClick(this.inventoryWindow(bot.inventory,op),(pin: any)=>
            runCraft(pin,()=>wait(dispatchInput(op,()=>bot.craft(recipe,n,null)))));
        }
        return this.withDynamicWindowClick({ allowedType:/crafting/i },op,async (pin: any)=>{
          const run=()=>bot.craft(recipe,n,table);
          const allowed=()=>canUseTable(table.position);
          await runCraft(pin,()=>{
            if (!pin.window) return this.withStationInput(table,op,run,allowed);
            if (!isOpenTableAt(table.position) || this.rawBlock(table.position)?.name!=='crafting_table')
              throw notSent(error(E.BODY_BUSY,'Crafting table window is no longer available.',undefined));
            if (!allowed()) throw notSent(error(E.POLICY_DENIED,'Station use denied by policy.',undefined));
            return reuseOpenTable(pin,run);
          });
          if (pin.window && bot.currentWindow===pin.window) openedHere={window:pin.window,generation:pin.generation,pos:table.position};
        });
      };
      const recipes=bot.recipesFor(id,null,1,table ?? null);
      const validRecipes=recipes.filter((r: any)=>(!r.requiresTable || table) &&
        (!ctx.recipe || (r.result.count===ctx.recipe.yield &&
          r.delta.filter((d: any)=>d.count<0).length===Object.keys(ctx.recipe.cost).length &&
          r.delta.filter((d: any)=>d.count<0).every((d: any)=>ctx.recipe.cost[bot.registry.items[d.id].name]===-d.count))) && r.delta.every((d: any)=>
        d.count>=0 || this.ledger.count(bot.registry.items[d.id].name,44)>=-d.count*count));
      const recipeMaxReps=(r: any)=>Math.min(...r.delta.filter((d: any)=>d.count<0).map((d: any)=>
        Math.floor(this.ledger.count(bot.registry.items[d.id].name,44)/Math.max(1,-d.count))));
      const recipe=validRecipes.length>1
        ? [...validRecipes].sort((a: any,b: any)=>recipeMaxReps(b)-recipeMaxReps(a))[0]
        : validRecipes[0];
      if (!recipe) throw wholeNotSent(error(E.BAD_ARGUMENT,'No available recipe with materials for '+count+' repetitions of '+item+'.',
        'Check ingredients and, for a 3x3 recipe, enable a crafting table within four blocks.'));
      if(ledger.inventoryStateStale && bot._syncWindow) {
        await this.syncPlayerInventory(op,()=>!ledger.inventoryStateStale,800);guard();
      }
      if(count>1 && ledger.inventoryStateStale) throw wholeNotSent(error(E.BODY_BUSY,'Craft inventory is not synchronized.',undefined));
      const recipeSpec=recipeInventory(recipe,item,count,bot.registry,ctx.recipe?.returns);
      if (ctx?.allowEnchantedIngredients !== true) {
        const mult = Number.isFinite(recipeSpec.count) ? recipeSpec.count : count;
        for (const [ingName, perCraftQty] of Object.entries(recipeSpec.cost ?? {})) {
          const reqQty = Number(perCraftQty) * mult;
          let plainCount = 0;
          let enchantedCount = 0;
          for (let sIdx = STORAGE_SLOTS_START; sIdx <= STORAGE_SLOTS_END; sIdx++) {
            const st = ledger.item?.(sIdx) ?? ledger.slots?.get?.(sIdx);
            if (!st || st.name !== ingName || !(st.count > 0)) continue;
            if (isHighValueEnchanted(st)) enchantedCount += st.count;
            else plainCount += st.count;
          }
          if (plainCount < reqQty && enchantedCount > 0) {
            throw wholeNotSent(new ContractError(E.BAD_ARGUMENT, `Refusing to consume enchanted ${ingName} during craft.`,
              { details: { reason: 'enchanted_ingredient_protected', item: ingName } }));
          }
        }
      }
      const capacity=simulateCraft(ledger,recipeSpec,this.data);
      if(!capacity.ok) {
        if(capacity.reason==='inventory_full')throw inventoryFull();
        throw wholeNotSent(new ContractError(E.BAD_ARGUMENT,'Server-backed recipe ingredients are insufficient.',
          {details:{reason:'missing_item',missing:capacity.missing}}));
      }
      const before=this.authoritativeCount(item), expected=recipe.result.count*count;
      const outputKey=itemVariantKey(recipeSpec.item);
      const isOutput=(stack: any)=>{
        if (stack.name!==item) return false;
        const tags=stack.nbt?.value;
        // A fresh tool may be sent with an explicit zero Damage tag.
        const pristine=tags?.Damage?.value===0 && Object.keys(tags).length===1;
        return itemVariantKey(pristine ? {...stack,nbt:null} : stack)===outputKey;
      };
      const outputCount=()=>{
        let total=0;
        for(const [slot,stack] of ledger.slots) {
          if(slot<=STORAGE_SLOTS_END && isOutput(stack)) total+=stack.count;
        }
        return total;
      };

      // In MC 1.20.1, placing a multi-slot recipe's first ingredient leaves slot 0 empty->empty
      // so no set_slot packet arrives and Mineflayer's waitForWindowUpdate stalls 20s unless nudged.
      const cleanups=[];
      let confirmedBatches=0;
      const cursorClean=()=>{
        const win=bot.currentWindow;
        return !(bot.inventory.selectedItem || win?.selectedItem || (win ? ledger.current?.cursor : s?.playerCursor));
      };
      const assertSettled=()=>{
        if (ledger.inventoryStateStale || !cursorClean())
          throw unconfirmed('Craft inventory or cursor could not be synchronized.',batchPin?.sent?'sent':'inDoubt');
      };
      const sameCraftWindow=()=>{
        const pin=repetition?.pin, generation=ledger.windowGeneration;
        if (!pin || pin.blocked) return false;
        if (pin.isPlayer || !pin.window) return !bot.currentWindow && generation===repetition.generation;
        return bot.currentWindow===pin.window && generation===pin.generation ||
          pin.clientClosed && !bot.currentWindow && generation===pin.generation+1 && ledger.closed?.window===pin.window;
      };
      const ready=()=>sameCraftWindow() && cursorClean() && repetition.output &&
        (repetition.resultSent || !repetition.pin.sent && (repetition.pin.isPlayer || !repetition.pin.window));
      const onCraftReceipt=(p: any)=>{
        if (!repetition || p.epoch!==epoch || !sameCraftWindow()) return;
        const {pin}=repetition;
        const playerReceipt=p.windowId===0 || p.windowId===-2;
        const fromWindow=pin.window && !pin.isPlayer ? p.windowId===pin.windowId || !bot.currentWindow && playerReceipt : playerReceipt;
        if (fromWindow && p.inventory) repetition.output=outputCount()-repetition.before>=recipe.result.count;
        if (ready()) repetition.done.resolve();
      };
      const awaitOutput=async(ms: any)=>{
        if (ready() || ms<=0) return ready();
        let timer;
        try {
          await abortable(Promise.race([repetition.done.promise,new Promise(resolve=>{timer=setTimeout(resolve,ms);})]),signal);
        } finally {clearTimeout(timer);}
        guard();
        return ready();
      };
      if(count>1) {
        this.on('inventoryReceipt',onCraftReceipt);
        cleanups.push(()=>this.off('inventoryReceipt',onCraftReceipt));
      }
      const watchWindow=(win: any)=>{
        if (!win || typeof win.on!=='function' || typeof win.off!=='function') return;
        let timer: any=null;
        const arm=()=>{
          clearTimeout(timer);
          if (signal.aborted || !bot._syncWindow) return;
          timer=setTimeout(()=>{
            if (signal.aborted) return;
            const active=win===bot.inventory || bot.currentWindow===win;
            const waiting=(typeof win.listenerCount==='function' ? win.listenerCount('updateSlot:0') : 0)>0;
            if (active && waiting) Promise.resolve(bot._syncWindow(win)).catch(()=>{});
          },350);
        };
        const onNew=(ev: any)=>{ if (ev==='updateSlot:0') arm(); };
        const onUpdate=(slot: any)=>{ if (slot===0) { clearTimeout(timer); timer=null; } };
        win.on('newListener',onNew); win.on('updateSlot',onUpdate);
        if ((typeof win.listenerCount==='function' ? win.listenerCount('updateSlot:0') : 0)>0) arm();
        cleanups.push(()=>{ clearTimeout(timer); win.off('newListener',onNew); win.off('updateSlot',onUpdate); });
      };
      watchWindow(bot.inventory);
      watchWindow(bot.currentWindow);
      const onOpen=(win: any)=>watchWindow(win);
      if (typeof bot.on==='function' && typeof bot.off==='function') {
        bot.on('windowOpen',onOpen);
        cleanups.push(()=>bot.off('windowOpen',onOpen));
      }

      const dirtyGrid=()=>Boolean(bot.inventory?.selectedItem) ||
        [1,2,3,4].some(i=>Boolean(bot.inventory?.slots?.[i]));
      const recoverGrid=async(beforeCraft=false)=>{
        if (!bot._syncWindow || !dirtyGrid()) return;
        if (bot._client?.write) {
          const close=()=>bot._client.write('close_window',{ windowId:0 });
          if (beforeCraft) dispatchInput(op,close); else close();
        }
        await this.syncWindowOnce(bot.inventory,op,this.inventoryWaitMs(op,700));
      };

      let primaryErr=null;
      try {
        guard();
        if (!table && bot._syncWindow) {
          await recoverGrid(true); guard();
        }
        if (!cursorClean()) throw unconfirmed('Craft cursor is not empty.','inDoubt');
        if (count>1) {
          for (let i=0;i<count;i++) {
            guard();
            batchPin=null;
            if (bot.currentWindow && (!table || !isOpenTableAt(table.position)) ||
                table && (!canUseTable(table.position) || this.rawBlock(table.position)?.name!=='crafting_table' ||
                  !bot.currentWindow && !this.workHit('use',table.position,bot)) ||
                !simulateCraft(ledger,{...recipeSpec,count:1},this.data).ok) break;
            repetition={before:outputCount(),generation:ledger.windowGeneration,done:Promise.withResolvers(),output:false};
            await craft(recipe,1); guard();
            await awaitOutput(this.inventoryWaitMs(op,250));
            if ((!ready() || ledger.inventoryStateStale) && bot._syncWindow && sameCraftWindow()) {
              await this.syncWindowOnce(bot.currentWindow??bot.inventory,op,this.inventoryWaitMs(op,700));
              await awaitOutput(this.inventoryWaitMs(op,80));
            }
            assertSettled();
            if (!ready()) {
              if (batchPin?.sent) throw unconfirmed('Craft output was not confirmed by the server.');
              break;
            }
            confirmedBatches++;
            repetition=null;
          }
        } else {
          await craft(recipe,count); guard();
          if (bot._syncWindow && (!table || ledger.inventoryStateStale || !cursorClean() || this.authoritativeCount(item)-before<expected)) {
            await this.syncPlayerInventory(
              op,
              ()=>!ledger.inventoryStateStale && cursorClean() && this.authoritativeCount(item)-before>=expected,
              1500
            );
            guard();
          }
        }
      } catch (err: any) {
        primaryErr=err;
        if (err.code!==E.UNCONFIRMED_EFFECT && (batchPin?.sent || ctx.recipe && err.details?.dispatch!=='notSent'))
          throw unconfirmed(err.message,batchPin?.sent?'sent':'inDoubt');
        throw err;
      } finally {
        for (const off of cleanups) off();
        if (!table && bot._syncWindow && !signal.aborted && epoch===this.epoch && dirtyGrid()) {
          try { await recoverGrid(); }
          catch (recErr) { if (!primaryErr) throw recErr; }
        }
      }
      assertSettled();
      const crafted=count>1 ? confirmedBatches*recipe.result.count : Math.max(0,this.authoritativeCount(item)-before);
      if (count===1 && batchPin?.sent && crafted<expected) throw unconfirmed('Craft output was not confirmed by the server.');
      const partial=crafted<expected;
      return { item,requested:count,crafted,partial,effects:partial ? FX.PARTIAL : FX.CONFIRMED };
    });
  },
  async syncWindowOnce(this: MineflayerDriverHost, window: any,{bot,guard,signal}: Record<string, any>,timeoutMs=1500) {
    if (!bot._syncWindow || timeoutMs<=0) return { timedOut:false };
    const s=this.session;
    const isPlayer=Boolean(bot.inventory && window===bot.inventory);
    const syncPin={
      window,
      isPlayer,
      windowId:isPlayer ? (window?.id ?? 0) : window?.id,
      generation:this.ledger.windowGeneration,
    };
    const prevSync=s ? s.activeSyncWindow : null;
    if (s) s.activeSyncWindow=syncPin;
    const owned: any[]=[];
    const prev=new Map();
    let depth=0;
    for (const m of ['once','on','addListener']) {
      if (typeof bot[m]!=='function') continue;
      prev.set(m,Object.getOwnPropertyDescriptor(bot,m));
      const orig=bot[m];
      bot[m]=function(this: any, ev: any,fn: any,...rest: any[]) {
        if (depth===0 && typeof fn==='function') owned.push([ev,fn]);
        depth++;
        try { return orig.call(this,ev,fn,...rest); }
        finally { depth--; }
      };
    }
    let timer, timedOut=false, syncSettled=false, failed=false, sync;
    try { sync=Promise.resolve(bot._syncWindow(window)); }
    catch (err) { sync=Promise.reject(err); }
    finally {
      for (const [m,desc] of prev) {
        if (desc) Object.defineProperty(bot,m,desc);
        else delete bot[m];
      }
    }
    sync.then(()=>{ syncSettled=true; },()=>{ syncSettled=true; });
    try {
      await abortable(Promise.race([
        sync,
        new Promise<void>(resolve=>{ timer=setTimeout(()=>{ timedOut=true; resolve(); },timeoutMs); }),
      ]),signal);
    } catch (err) {
      if (signal.aborted) throw err;
      failed=true;
      /* Only inbound packets can supply missing evidence. */
    } finally {
      clearTimeout(timer);
      if (s && s.activeSyncWindow===syncPin) s.activeSyncWindow=prevSync;
      const remove=bot.removeListener ?? bot.off;
      if (!syncSettled && typeof remove==='function') {
        for (const [ev,fn] of owned) remove.call(bot,ev,fn);
      }
      sync.catch(()=>{});
    }
    guard();
    return failed ? { timedOut, failed: true } : { timedOut };
  },
  async syncEvidence(this: MineflayerDriverHost, window: any,op: any,timeoutMs=1500) {
    await this.syncWindowOnce(window,op,timeoutMs);
  },
  async waitForCondition(this: MineflayerDriverHost, op: any,checkFn: any,timeoutMs: any,events: any) {
    return waitForDriverCondition(op, checkFn, timeoutMs, events);
  },
  async syncPlayerInventory(this: MineflayerDriverHost, op: any,ready: any=null,timeoutMs=1500) {
    const { bot,guard,signal }=op;
    if (!bot._syncWindow) return;
    const deadline=Date.now()+timeoutMs;
    const isReady=()=>!bot.inventory?.selectedItem && (!ready || ready());
    const events=[
      [this,'serverInventory'],[this,'serverEquipment'],[this,'epoch'],
      [bot,'heldItemChanged'],[bot,'setWindowItems:0'],[bot,'windowOpen'],[bot,'windowClose'],
    ];
    for (let attempt=0; attempt<3; attempt++) {
      const remaining=deadline-Date.now();
      if (remaining<=0) break;
      const { timedOut }=await this.syncWindowOnce(bot.inventory,op,remaining);
      if (isReady() || timedOut) break;
      if (attempt>=2) break;
      const pauseMs=Math.min(50,Math.max(1,deadline-Date.now()));
      if (pauseMs<=0) break;
      await this.waitForCondition(op,isReady,pauseMs,events);
      if (isReady()) break;
      if (!bot.inventory?.selectedItem) {
        const extraMs=Math.min(50,Math.max(1,deadline-Date.now()));
        if (extraMs>0) await this.waitForCondition(op,isReady,extraMs,events);
        break;
      }
    }
  },
  isProtectedCell(this: MineflayerDriverHost, pos: any,dimension: any) {
    return isDriverProtectedCell(this, pos, dimension);
  },
  findRecipes(this: MineflayerDriverHost, { name,limit=16,useTable=true }: Record<string, any>={}) {
    const bot=this.session?.bot;
    if (!bot?.recipesFor || !bot?.registry) return [];
    const table=useTable
      ? (this.findBlocks({ block:'crafting_table',radius:5,limit:8 }).map((m: any)=>this.rawBlock(m.pos)).find((b: any)=>b?.name==='crafting_table') ?? null)
      : null;
    const summarize=(itemName: any,recipe: any)=>{
      const ingredients: Record<string, number>={};
      for (const d of recipe.delta ?? []) {
        if (d.count<0) {
          const dep=bot.registry.items?.[d.id]?.name ?? String(d.id);
          ingredients[dep]=(ingredients[dep] ?? 0)+(-d.count);
        }
      }
      return {
        item:itemName,
        yield:recipe.result?.count ?? 1,
        requiresTable:Boolean(recipe.requiresTable),
        ingredients,
      };
    };
    const results=[];
    const candidates=name
      ? [[name,bot.registry.itemsByName?.[name]?.id]]
      : (Object.entries(bot.registry.itemsByName ?? {}) as Array<[string, any]>).map(([k,v])=>[k,v?.id]);
    for (const [itemName,id] of candidates) {
      if (id==null) continue;
      const list=bot.recipesFor(id,null,1,table) ?? [];
      for (const r of list) {
        if (r.requiresTable && !table) continue;
        results.push(summarize(itemName,r));
        if (results.length>=limit) return results;
      }
    }
    return results;
  }
};
