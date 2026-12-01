import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import mineflayer from 'mineflayer';
import minecraftData from 'minecraft-data';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX, TARGET_MC_VERSION, isHighValueDrop } from '../contracts/index.js';
import { notSent, PlacementVerifier, uncertain } from './placement-verifier.js';
import { ActionTxnManager } from './action-txn.js';
import { cancelHeldUse, createSequenceCounter, sendArmSwing, sendBlockPlace } from './protocol/input-763.js';
import { createDig763Plugin, installDig763 } from './protocol/dig-763.js';
import { createPickupController, dropApproachKey } from './inventory/pickup.js';
import { isEyeSubmerged, quoteDig } from './world/work-quote.js';
import { journeyHints, TacticalContext } from './world/tactical-context.js';
import { planBreathEscape } from './reflex/breath-plan.js';
import { executeUse } from './v5/use-executor.js';
import { executeWindow, inferCraftingResultSlot, inspectWindow } from './v5/window-executor.js';
import { executeControl, executeDrop, executeLook, executeWait } from './v5/control-executor.js';
import { scanAround } from './scan-around.js';
import { BlockWritePolicy } from '../policy/block-write-policy.js';
import { OwnerRegistry } from '../policy/owner-registry.js';
import { Executor, Goals, Locomotion, NavigationEngine, TerrainView, TripMemory, WorldGeometry, createGuardedPhysicsPlugin, routeSpec, verifyNavigationStep } from './navigation/index.js';
import { isStableWaterExit } from './navigation/locomotion.js';
import { installDismountFix } from './navigation/dismount-physics.js';
import { placementCells } from './navigation/work-geometry.js';
import { blockProperties, cell, distance, key, offset, withinPickupBox } from './navigation/terrain.js';
import { chooseMiningTool, chooseFood, scoreThreat } from './policies.js';
import { ANCHOR_KINDS, AutonomyStack, FATAL_HAZARDS, isWithinLeash, snapshotActiveReflex, StopLatch, AUTONOMY_TIERS as T } from './autonomy-stack.js';
import { MineflayerFallWater, readDimensionTypes } from './reflex/mineflayer-fall-water.js';
import { resolveAttackCooldownMs } from './combat/melee.js';
import { chooseBetterArmor } from './combat/defense-planner.js';
import { buildFullCombatKit, createCombatEpisodeStore, evaluateDefenseIntent } from './combat/defense-adapter.js';
import { isCreeperFusing } from './combat/targeting.js';
import { runCombatEncounter } from './combat/encounter.js';
import { ProjectileShotTracker, RANGED_DAMAGE_TYPES } from './combat/projectile-763.js';
import { assertLegalCombatTarget, isHostileEntity, isNonCombatEntity, isPlayerEntity } from '../policy/entity-policy.js';
import { WorldQuery, buildToolSnapshot, DamageWindowTracker, buildThreatSample, isRangedThreatEntity, sampleHostileProjectiles, getRegistryTables, sectionCoord } from './world-query/index.js';
import { PlayerSlots, equipmentSlots, handSlot, mapPlayerSetSlot, safeDroppedItem, toUpdateSlotItem } from './inventory/player-slots.js';
import { makeItemRef, verifyItemRef } from './inventory/item-ref.js';
import { ContainerMemory } from './inventory/container-memory.js';
import { planMinimalMoveClicks } from './inventory/window-clicks.js';
import { freeStorageFor, itemVariantKey, resolveMaxStackSize, simulateCraft,
  STORAGE_SLOTS_START, STORAGE_SLOTS_END, OFFHAND_SLOT } from './inventory/capacity.js';
import { compilePlacementSpec } from './world/placement-spec.js';
import { abortable, abortReason, check, computeAttributeValue, damageKinds, error, interrupted,
  isInteractiveBlock, normalize, sourceId, toWorldAge, vec, viewCosine, wholeNotSent, xyz } from './world/driver-helpers.js';

const meleeTypes=new Set(['player_attack']);
const axes=['x','y','z'];
const point=p=>p && axes.every(k=>Number.isFinite(p[k])) ? { x:Number(p.x), y:Number(p.y), z:Number(p.z) } : null;
const dimensionName=name=>typeof name==='string' && name ? name.replace(/^minecraft:/,'') : null;
const deathHint=(pos,dimension,at,source)=>({pos,dimension,at,source,hintOnly:true});
const samePoint=(a,b)=>Boolean(a && b && a.x===b.x && a.y===b.y && a.z===b.z);
const withCount=(item,count)=>count>0?{...item,count}:null;
const sameStack=(a,b)=>{
  const left=a??null, right=b??null;
  return left==null || right==null ? left===right : left.count===right.count && itemVariantKey(left)===itemVariantKey(right);
};
const STONE_CLASS_BLOCKS=new Set(['stone','deepslate','granite','diorite','andesite','tuff']);
const DIRT_CLASS_BLOCKS=new Set(['dirt','grass_block','podzol','mycelium','coarse_dirt','rooted_dirt']);
const SAND_CLASS_BLOCKS=new Set(['sand','red_sand','gravel']);
const changedDigTarget=(block,expected)=>!block ? 'unloaded'
  : ['air','cave_air','void_air'].includes(normalize(block.name)) ? 'air'
  : expected && normalize(block.name)!==expected ? 'target_changed' : null;
const HAZARDOUS_DIG_BLOCKS=new Set(['lava','flowing_lava','fire','soul_fire','magma_block','cactus','sweet_berry_bush','wither_rose','powder_snow']);
const PROCESSING_CONTAINERS=new Set(['furnace','blast_furnace','smoker']);
const DRAINING_CONTAINERS=new Set(['hopper']);
const NEAR_WORLD_MUTATION_RADIUS=26;
const NEAR_CHUNK_MUTATION_RADIUS=2;
const SHIELD_REBLOCK_COOLDOWN_MS=600;
const VITAL_TRAPPED_THROTTLE_MS=2000;
const DIG_CLICK_TIMEOUT=500;
const ROUTINE_REFLEX_INTERVAL_MS=220;
const COSMETIC_GAZE_MAX_STEP_RAD=0.28;
const COSMETIC_GAZE_TTL_MS=2500;
const dayPhaseFromTime=rawTod=>{
  if (!Number.isFinite(rawTod)) return null;
  const tod=((rawTod%24000)+24000)%24000;
  return tod<1000||tod>=23000 ? 'dawn' : tod<12000 ? 'day' : tod<13000 ? 'dusk' : 'night';
};
const computeLoadedChunkRadius=(bot,pos,s=null)=>{
  const world=bot?.world;
  if (!world || typeof world.getColumn!=='function' || !pos) return null;
  const bcx=Math.floor(pos.x/16), bcz=Math.floor(pos.z/16);
  const seq=s?.chunkEventSeq ?? 0;
  const cached=s?.loadedChunkRadiusCache;
  if (cached && cached.world===world && cached.bcx===bcx && cached.bcz===bcz && cached.seq===seq) {
    return cached.radius;
  }
  if (!world.getColumn(bcx,bcz)) {
    if (s) s.loadedChunkRadiusCache={ world,bcx,bcz,seq,radius:null };
    return null;
  }
  let radius=0;
  for (let r=1;r<=24;r++) {
    let full=true;
    for (let d=-r;d<=r;d++) {
      if (!world.getColumn(bcx+d,bcz-r) || !world.getColumn(bcx+d,bcz+r) ||
          !world.getColumn(bcx-r,bcz+d) || !world.getColumn(bcx+r,bcz+d)) {
        full=false;
        break;
      }
    }
    if (!full) break;
    radius=r;
  }
  if (s) s.loadedChunkRadiusCache={ world,bcx,bcz,seq,radius };
  return radius;
};
const lookAngles=(e,p)=>{
  const dx=p.x-e.position.x, dz=p.z-e.position.z, dy=p.y-e.position.y-(e.eyeHeight??1.62);
  return [Math.atan2(-dx,-dz),Math.atan2(dy,Math.hypot(dx,dz))];
};
function decodeSlotStack(bot,wire) {
  if(!wire || wire.present===false || wire.itemId==null || !(wire.itemCount>0))return null;
  const registry=bot.registry;
  if(registry?.type==='pc' && typeof registry.supportFeature==='function') {
    const item=toUpdateSlotItem(bot,wire);
    if(!item?.name)return null;
    const {name,count,nbt,enchants,durabilityUsed,customName,metadata,stackSize}=item;
    // Flatten the getters: subsequent count projections and slot snapshots
    // must retain the same variant identity as a real window Item.
    return {name,count,nbt,...(enchants.length && {enchants}),...(durabilityUsed>0 && {durabilityUsed}),
      ...(customName!=null && {customName}),...(metadata && {metadata}),...(stackSize && {stackSize})};
  }
  const name=registry.items[wire?.itemId]?.name;
  return name && wire?.itemCount>0 ? {name,count:wire.itemCount,nbt:wire.nbtData??null}:null;
}
const inventoryFull=()=>wholeNotSent(new ContractError(E.BODY_BUSY,'The player inventory cannot fit the output.',
  {details:{reason:'inventory_full'}}));
const regionOf=pos=>axes.map(k=>Math.floor(pos[k]/4)).join(',');
function resetAir(s) {
  s.ownOxygenLevel=null;
  s.airSupply=null;
  s.suppressForeignBreath=null;
  if (s.bot) s.bot.oxygenLevel=null;
}
const switchedHazard=(hazard,current)=>new ContractError(E.NO_PATH,'Vital escape changed to '+current+'.',
  {details:{reason:'hazard_switched',hazard,switchedHazard:current}});

function recipeInventory(recipe,item,count,registry,returns) {
  const named=entries=>entries.flatMap(i=>{
    const name=registry.items[i?.id]?.name;
    return name?[{name,count:Math.abs(i.count||1),...(i.metadata && {metadata:i.metadata})}]:[];
  });
  const cost=named(recipe.inShape?.flat() ?? recipe.ingredients ?? recipe.delta.filter(d=>d.count<0));
  const outputId=recipe.result.id??registry.itemsByName[item]?.id;
  const remaining=recipe.outShape ? named(recipe.outShape.flat()) : named(recipe.delta.filter(d=>d.count>0)
    .map(d=>({...d,count:d.count-(d.id===outputId?recipe.result.count:0)})).filter(d=>d.count>0));
  return {cost,item:{name:item,...(recipe.result.metadata && {metadata:recipe.result.metadata})},
    yield:recipe.result.count,count,returns:returns??remaining};
}

// A physical input starts when Mineflayer accepts the dispatch, not when its
// promise resolves. The lease owner records only the first input across calls.
function dispatchInput(ctx,send) {
  ctx.guard();
  if (ctx && typeof ctx==='object') {
    ctx._dispatched=true;
    ctx._onDispatched?.();
  }
  const result=send();
  if (result!==false) {
    ctx.markFirstInput?.(); // the packet gate returns false for a declined write
    ctx.mutationRecord?.markInput?.();
  }
  return result;
}

function preserveOrAnnotateAbort(signal,op,err) {
  if (err instanceof ContractError && err.details?.dispatch) return err;
  const base=abortReason(signal);
  const existingDispatch=err?.details?.dispatch;
  const hasWritten=op?._trackMutationOnly ? Boolean(op._mutated) : Boolean(op?._mutated || op?._dispatched);
  const dispatch=existingDispatch ?? (hasWritten ? 'sent' : 'notSent');
  const effects=dispatch==='notSent' ? FX.CONFIRMED : FX.UNKNOWN;
  return new ContractError(base.code,base.message,{
    hint:base.hint,
    details:{
      ...(err?.details && typeof err.details==='object' ? err.details : {}),
      ...(base.details && typeof base.details==='object' ? base.details : {}),
      dispatch,
      effects,
    },
  });
}

export function createMineflayerDriver(profileConfig, options={}) {
  return new MineflayerDriver(profileConfig,options);
}

class MineflayerDriver extends EventEmitter {
  constructor(profile,{ resolveEndpoint, createBotImpl=mineflayer.createBot, digConfirmTimeoutMs, plugins, blockPolicy, loadPathfinder, tryAcquireFallWaterLease, getFallWaterTimingEnvelope }) {
    super();
    Object.assign(this,{ profile,resolveEndpoint,createBotImpl,loadPathfinder });
    this.tryAcquireFallWaterLease=tryAcquireFallWaterLease;
    this.getFallWaterTimingEnvelope=getFallWaterTimingEnvelope;
    this.plugins=plugins;
    this.usesNavigationEngine=true;
    this.blockPolicy=blockPolicy ?? new BlockWritePolicy(profile.writePolicy);
    if (!blockPolicy) {
      for (const region of profile.writePolicy?.protectedRegions ?? []) this.blockPolicy.addProtectedRegion({...region,worldProfile:profile.name});
      for (const zone of profile.writePolicy?.authorizedZones ?? []) this.blockPolicy.addAuthorizedZone({...zone,worldProfile:profile.name});
    }
    this.data=minecraftData(TARGET_MC_VERSION);
    this.ledger=new PlayerSlots();
    this.verifier=new PlacementVerifier(this,{ digConfirmTimeoutMs });
    this.actionTxn=new ActionTxnManager({ body:this, placementVerifier:this.verifier, ledger:this.ledger });
    this._activeHold=null;
    this._activeControlKeys=new Set();
    this.controls=new AbortController();
    this.pending=new Set();
    this.autoDefend=true;
    this.combatStepEvaluator ??= verifyNavigationStep;
    this.stopLatch=new StopLatch();
    this.ownerRegistry=new OwnerRegistry({ owners:profile.owners ?? [], authMode:profile.auth ?? 'offline' });
    this._sharedAutonomyBound=false;
    this._appliedStopGen=0;
    this._hostArbiter=null;
    this._isForegroundActive=null;
    this._fallWaterReflexEnabled=false;
    this.autonomy=new AutonomyStack({stopLatch:this.stopLatch,worldProfile:profile.name});
    if(profile.baseAnchor)this.autonomy.setAnchor(ANCHOR_KINDS.BASE,{...profile.baseAnchor,worldProfile:profile.name,
      dimension:profile.baseAnchor.dimension??'overworld',source:'profile'});
    this.autonomy.ensureSlotRules();
    this.containerMemory=new ContainerMemory({ maxEntries:64 });
    this.isNavBlocked=(k,{ includePrepared=true,ignorePreparedPacket=null }={})=>
      this.isNavBlockedCell(k,{ includePrepared,ignorePreparedPacket });
    this.isWriteFenced=(k,{ includePrepared=true,ignorePreparedPacket=null }={})=>
      this.isWriteFencedCell(k,{ includePrepared,ignorePreparedPacket });
    this.isCellUncertain=(k,{ includePrepared=true,ignorePreparedPacket=null }={})=>
      this.isNavBlockedCell(k,{ includePrepared,ignorePreparedPacket });
    this.pickupController=createPickupController({
      getBot:()=>this.session?.bot ?? null,
      getSession:()=>this.session ?? null,
      getLedger:()=>this.ledger,
      getData:()=>this.data,
      getTerrain:()=>this.terrain(),
      eventEmitter:this,
      getEpoch:()=>this.epoch,
      getDimension:()=>this.session?.bot?.game?.dimension ?? this.session?.dimension ?? null,
      getAuthoritativeCount:name=>this.authoritativeCount(name),
      getSlotSnapshot:()=>this.ledger.snapshotSlots({ includeCrafting:false,includeArmor:false }),
      runNavigation:(goal,navOpts,op)=>this.runNavigation(goal,navOpts,op),
      waitForCondition:(op,pred,ms,events)=>this.waitForCondition(op,pred,ms,events),
    });
    this.worldQuery=new WorldQuery({
      getBot:()=>this.session?.bot ?? null,
      mcData:this.data,
      rawBlock:pos=>this.session?.bot ? this.rawBlock(pos) : null,
      isCellUncertain:k=>this.isNavBlockedCell(k),
      getEpoch:()=>this.epoch,
      getDimension:()=>this.session?.bot?.game?.dimension ?? this.session?.dimension ?? 'overworld',
    });
    this._inGenericPlaceDepth=0;
    this._wrappedGenericPlaceBots=new WeakSet();
    this.telemetryData={ lastTickAt:null, tickDeltas:[], blockPackets:0, inventoryPackets:0, lastWorldTime:null, serverTpsSamples:[] };
  }

  _wrapBotGenericPlace(bot) {
    if (!bot || typeof bot._genericPlace!=='function' || this._wrappedGenericPlaceBots.has(bot)) return;
    const rawPlace=bot._genericPlace.bind(bot);
    const wrappedPlace=(...args)=>{
      this._inGenericPlaceDepth++;
      try { return rawPlace(...args); }
      finally { this._inGenericPlaceDepth--; }
    };
    bot._genericPlace=wrappedPlace;
    this._wrappedGenericPlaceBots.add(bot);
    if (this.session?.bot===bot && Array.isArray(this.session.removers)) {
      this.session.removers.push(()=>{
        if (bot._genericPlace===wrappedPlace) bot._genericPlace=rawPlace;
        this._wrappedGenericPlaceBots.delete(bot);
      });
    }
  }

  _hasPendingDoorOrPrepared(k,{ includePrepared=true,ignorePreparedPacket=null }={}) {
    const ignoreOwnPrepared=ignorePreparedPacket!=null && this.prepared?.packet===ignorePreparedPacket;
    const prep=(includePrepared && !ignoreOwnPrepared) ? this.prepared : null, prepPos=prep?.packet?.pos ?? prep?.pos;
    const mem=this.session?.navigationMemory;
    const dim=this.session?.bot?.game?.dimension ?? this.session?.dimension ?? 'overworld';
    return Boolean(
      (mem?.pendingDoors?.has(k) && (mem.epoch==null || mem.epoch===this.epoch) && (!mem.dimension || mem.dimension===dim)) ||
      ((prep?.cells?.some(p=>key(p)===k) || prepPos && key(prepPos)===k) &&
        (prep?.packet?.epoch==null || prep.packet.epoch===this.epoch))
    );
  }

  isNavBlockedCell(k,opts={}) {
    const skipActivePlaceGeo=Boolean(
      this._inGenericPlaceDepth>0 &&
      !this.verifier?.uncertainCells?.has(k) &&
      !((this.session?.activeDigKeys?.get(k) ?? 0)>0)
    );
    return Boolean(
      (!skipActivePlaceGeo && this.verifier?.isGeometryUncertain?.(k)) ||
      this.verifier?.uncertainCells?.has(k) ||
      this._hasPendingDoorOrPrepared(k,opts)
    );
  }

  isWriteFencedCell(k,opts={}) {
    return Boolean(
      this.verifier?.isWriteLocked?.(k) ||
      this.isNavBlockedCell(k,opts)
    );
  }

  _createGeometrySetFacade() {
    const driver=this;
    const manualKeys=new Set();
    return {
      _manualKeys:manualKeys,
      add(k) {
        manualKeys.add(k);
        driver.verifier?.markGeometryUncertain?.(k,{ epoch:driver.epoch,ttlMs:Infinity });
        return this;
      },
      has(k) {
        return Boolean(driver.verifier?.isGeometryUncertain?.(k));
      },
      delete(k) {
        manualKeys.delete(k);
        return Boolean(driver.verifier?.confirmGeometryCell?.(k));
      },
      clear() {
        for (const k of [...manualKeys]) {
          if (!driver.verifier?.isWriteLocked?.(k)) {
            driver.verifier?.confirmGeometryCell?.(k);
          }
        }
        manualKeys.clear();
      },
      purgeColumn(cx,cz) {
        for (const k of [...manualKeys]) {
          if (driver.verifier?.isWriteLocked?.(k)) continue;
          const first=k.indexOf(','), last=k.lastIndexOf(',');
          if (first<0 || last<=first) continue;
          const x=Number(k.slice(0,first)), z=Number(k.slice(last+1));
          if (Math.floor(x/16)===cx && Math.floor(z/16)===cz) {
            manualKeys.delete(k);
            driver.verifier?.confirmGeometryCell?.(k);
          }
        }
      },
      [Symbol.iterator]() { return [...manualKeys].filter(k=>this.has(k))[Symbol.iterator](); },
    };
  }

  resetSessionState(s, mode='connect', { dimension=null }={}) {
    if (!s) return s;
    const ensureMap=k=>{ if (s[k]) s[k].clear(); else s[k]=new Map(); };
    const ensureSet=k=>{ if (s[k]) s[k].clear(); else s[k]=new Set(); };
    const ensureGeo=k=>{ if (s[k]) s[k].clear(); else s[k]=this._createGeometrySetFacade(); };
    if (mode!=='respawn') {
      ensureMap('activeDigKeys');
      ensureMap('attackers');
      ensureMap('relatedEntityIds');
    }
    ensureGeo('projectedPlaces');
    ensureMap('collectedBySelf');
    ensureMap('collectedByOther');
    ensureMap('entitySpawnKeys');
    ensureMap('entityLastDamageAt');
    ensureMap('trackedDrops');
    ensureSet('excludedDropIds');
    ensureMap('attributedDrops');
    ensureMap('cachedLosById');
    ensureMap('lastSamples');
    ensureSet('_seenHostiles');
    ensureSet('_seenCloseHostiles');
    ensureSet('_seenFusingCreepers');
    s.collectEventSeq=0;
    s.playerCursor=undefined;
    s.reflexProposals=[];
    s.foregroundAnchors=[];
    s.lastThreatSample=null;
    s.tactical=new TacticalContext();
    s.tacticalInputs=null;
    s.gaze=null;
    s.gazeCandidate=null;
    s.lastGazeAt=null;
    s.idleAloneSince=null;
    s._lastProposedGazeId=null;
    s.lastReflexEvalAt=null;
    s.lastReflexHealth=null;
    s.lastReflexFood=null;
    s.lastReflexOxygen=null;
    s.lastReflexSpawnSeq=null;
    s.lastReflexSectionRev=null;
    s.loadedChunkRadiusCache=null;
    s._defenseCache=null;
    s._combatEpisodeStore=null;
    s.lastLosScanAt=-Infinity;
    s.lastPlayerLosScanAt=-Infinity;
    s.lastNearWorldMutationAt=-Infinity;
    s.lastDamageEventAt=-Infinity;
    s.lastVitalTrappedAt=-Infinity;
    s.lastShieldBlockEndAt=-Infinity;
    s.absorption=0;
    s.lastDamageSourceId=null;
    s.lastDamageSourceAt=null;
    s.lastDamageType=null;
    s.lastDamageTypeAt=null;
    if (mode==='connect') {
      s.entitySpawnSeq=0;
      s.slotReceipt=0;
      s.writeGeneration=0;
      s.chunkEventSeq=0;
      s.ambience={ weather:undefined,weatherAt:-Infinity,dayPhase:undefined,dayPhaseAt:-Infinity,ownersInside:new Map(),ownerNearAt:-Infinity,tickCount:0 };
      s.levelId=null;
      s.respawnLevelChanged=false;
      s.waitingPhysicsAfterRespawn=false;
      s.sequenceCounter=createSequenceCounter(0);
      s.shotTracker=new ProjectileShotTracker({ epoch:this.epoch });
      resetAir(s);
      s.attackSpeedAttr=null;
      s.activeWrite=null;
      s.activeWindowClick=null;
      s.activeSyncWindow=null;
      s.allowSpawnSync=false;
      s.closingWindowId=null;
      s.closingWindowTracker=null;
      s.expectingWindowOpen=false;
      s.abandonedWindowOpen=null;
      s.closingOrphanWindow=null;
      s.gatedWrite=null;
      s.authPending=false;
      s.authTimer=null;
    } else if (mode==='epoch') {
      s.lastOpenedContainer=null;
      s.activeWrite=null;
      s.writeGeneration++;
      s.expectingWindowOpen=false;
      s.abandonedWindowOpen=null;
      s.closingOrphanWindow=null;
      s.shotTracker?.setEpoch?.(this.epoch);
      s.damageTracker?.reset(s.bot?.health,0);
    } else if (mode==='respawn') {
      s.respawnLevelChanged=false;
      if (dimension!==null) s.dimension=dimension;
      s.chunkEventSeq=(s.chunkEventSeq ?? 0)+1;
      this.autonomy.clearAnchor(ANCHOR_KINDS.WORK);
      this.autonomy.clearReturnIntent();
      s.ambience={ weather:undefined,weatherAt:-Infinity,dayPhase:undefined,dayPhaseAt:-Infinity,ownersInside:new Map(),ownerNearAt:-Infinity,tickCount:0 };
      s.shotTracker?.setEpoch?.(this.epoch);
      s.damageTracker?.reset(s.bot?.health,0);
      resetAir(s);
      s.attackSpeedAttr=null;
      this.telemetryData.lastWorldTime=null;
    }
    return s;
  }

  async connect(epoch) {
    if (this.session) throw error(E.BODY_BUSY,'Driver already connected.');
    if (this.profile.version !== TARGET_MC_VERSION) throw error(E.VERSION_MISMATCH,'This driver requires Java 1.20.1.');
    this.telemetryData={ lastTickAt:null, tickDeltas:[], blockPackets:0, inventoryPackets:0, lastWorldTime:null, serverTpsSamples:[] };
    this.worldQuery.clear();
    this.setEpoch(epoch);
    const s=this.session=this.resetSessionState({
      controller:new AbortController(),bot:null,removers:[],warnings:new Map(),navigationMemory:new TripMemory(),
      damageKinds:damageKinds(this.data.loginPacket?.dimensionCodec),damageTracker:new DamageWindowTracker(),
    },'connect');
    let shieldRaisedState=false;
    Object.defineProperty(s,'shieldRaised',{
      enumerable:true,
      configurable:true,
      get:()=>shieldRaisedState,
      set:value=>{
        const next=Boolean(value);
        if (shieldRaisedState && !next) s.lastShieldBlockEndAt=Date.now();
        if (shieldRaisedState!==next) s.lastThreatSample=null;
        shieldRaisedState=next;
      },
    });
    let openedContainerState=null;
    Object.defineProperty(s,'lastOpenedContainer',{
      enumerable:true,
      configurable:true,
      get:()=>openedContainerState,
      set:value=>{
        openedContainerState=value ?? null;
        if (openedContainerState && this.session===s) this._recordOpenedContainerSnapshot(s,openedContainerState);
      },
    });
    s.ultrawarm=null;
    s.dimensionMeta=null;
    s.dimensionTypes=new Map();
    s.fallWater=new MineflayerFallWater(this,s);
    const { signal }=s.controller;
    try {
      const { host,port,auth,version,username }=this.profile;
      if (!this.resolveEndpoint && !Number.isInteger(port)) throw error(E.BAD_ARGUMENT,'LAN profile requires an endpoint resolver.');
      const endpoint=this.resolveEndpoint ? await abortable(this.resolveEndpoint(this.profile,{ signal }),signal) : { host,port };
      check(signal);
      const opts={host:endpoint.host,port:endpoint.port,auth,version,username,hideErrors:true};
      if (this.createBotImpl===mineflayer.createBot) {
        opts.plugins={
          ...this.plugins,
          physics:createGuardedPhysicsPlugin(),
          digging:createDig763Plugin({
            ledger:this.ledger,
            body:this,
            getEpoch:()=>this.epoch,
            getDimension:()=>this.dimension(),
            sequenceCounter:s.sequenceCounter,
            ...(Number.isFinite(this.verifier?.digConfirmTimeoutMs) && { confirmTimeoutMs:this.verifier.digConfirmTimeoutMs }),
          }),
        };
      }
      if (auth==='microsoft') {
        s.authPending=true;
        const gate=s.gate=Promise.withResolvers();
        gate.promise.catch(()=>{});
        const setAuthTimer=ms=>{
          clearTimeout(s.authTimer);
          s.authTimer=setTimeout(()=>{
            if (this.session===s && s.authPending && !s.ended) {
              s.ended=true;
              s.gate?.reject(error(E.AUTH_FAILED,'Microsoft sign-in timed out.'));
            }
          },ms);
          s.authTimer.unref?.();
        };
        setAuthTimer(300000);
        opts.onMsaCode=data=>{
          if (this.session!==s || s.ended) return;
          if (Number.isFinite(data?.expires_in) && data.expires_in>0) setAuthTimer(data.expires_in*1000);
          this.emit('auth',{ epoch:this.epoch,state:'microsoft_device_code',...(data&&typeof data==='object'?data:{}) });
        };
        this.emit('auth',{ epoch:this.epoch,state:'pending',auth:'microsoft' });
      }
      const bot=s.bot=this.createBotImpl(opts);
      this.bind(s,bot);
      if (!s.authPending) this.armSpawn(s);
      this.loadPathfinder?.(bot);
    } catch (err) {
      if (this.session===s) await this.disconnect();
      throw err;
    }
  }

  armSpawn(s) {
    const gate=s.gate ?? (s.gate=Promise.withResolvers());
    if (gate.armed) return;
    gate.armed=true;
    gate.promise.catch(()=>{}); // A kick can precede the first waitForSpawn call.
    const timeout=setTimeout(()=>gate.reject(error(E.TIMEOUT,'Timed out waiting for spawn, inventory and loaded feet.')),15000);
    const poll=setInterval(()=>this.checkSpawn(s),50);
    gate.promise.finally(()=>{ clearInterval(poll); clearTimeout(timeout); }).catch(()=>{});
  }
  checkSpawn(s) {
    const { bot,gate }=s;
    if (!gate || gate.done || s.ended || s.authPending || !gate.spawned || !bot.entity?.position) return;
    if (!gate.inventory && !gate.syncRequested && Date.now()-gate.spawnedAt >= 500 && bot.inventory?.slots) {
      // A dimension transfer need not resend window 0. Request a fresh server
      // sync where supported; never seed the authoritative ledger from local slots.
      gate.syncRequested=true;
      if (bot._syncWindow) {
        s.allowSpawnSync=true;
        let syncPromise;
        try { syncPromise=Promise.resolve(bot._syncWindow(bot.inventory)); }
        finally { s.allowSpawnSync=false; }
        syncPromise.then(()=>{
          if (this.session===s && s.gate===gate) { gate.inventory=true; this.checkSpawn(s); }
        },err=>gate.reject(err));
      }
      else gate.inventory=true;
    }
    if (!gate.inventory || bot.blockAt(vec(bot.entity.position).floored()) == null) return;
    if (s.waitingPhysicsAfterRespawn && Date.now()-(gate.spawnedAt ?? 0)<1600) return;
    s.waitingPhysicsAfterRespawn=false;
    gate.done=true; gate.resolve();
    this._emitReadinessIfChanged();
  }
  readinessState() {
    const s=this.session;
    if (!s || s.ended) return 'offline';
    if (!s.gate?.done) return 'spawning';
    return this.autonomy?.readinessState?.()==='recovering' ? 'ready/recovering' : 'ready/available';
  }
  _emitReadinessIfChanged(reason=null) {
    const state=this.readinessState();
    if (state!=='ready/recovering' && state!=='ready/available') return;
    const recoveryReason=state==='ready/recovering' ? (reason ?? this.autonomy?._recoveryReason ?? null) : null;
    if (this._lastEmittedReadiness?.epoch===this.epoch &&
        this._lastEmittedReadiness?.state===state &&
        this._lastEmittedReadiness?.reason===recoveryReason) return;
    this._lastEmittedReadiness={ epoch:this.epoch,state,reason:recoveryReason };
    this.emit('readiness',{
      epoch:this.epoch,
      state,
      ...(recoveryReason && { reason:recoveryReason }),
    });
  }
  waitForSpawn(epoch) {
    if (epoch!==this.epoch) return Promise.reject(error(E.EPOCH_STALE,'Spawn generation changed.'));
    const s=this.session;
    if (!s?.bot || s.ended) return Promise.reject(error(E.NOT_CONNECTED,'Bot is not connected.'));
    if (!s.gate) this.armSpawn(s);
    return s.gate.promise;
  }
  setEpoch(epoch) {
    if (epoch===this.epoch) return;
    const prevEpoch=this.epoch;
    this._activeControlKeys.clear();
    this._lastEmittedReadiness=null;
    this.session?.fallWater?.reset('epoch_changed');
    this.telemetryData.tickDeltas=[]; this.telemetryData.lastTickAt=null;
    this.telemetryData.serverTpsSamples=[]; this.telemetryData.lastWorldTime=null;
    this.epoch=epoch;
    this.containerMemory?.clearEpoch?.(prevEpoch);
    if (!this._sharedAutonomyBound || this.autonomy.epoch!==epoch) {
      this.autonomy.setEpoch(epoch);
      this.autonomy.clearUnreachableCache();
    }
    if (!this._sharedAutonomyBound) this.stopLatch.onLifecycle('epoch');
    this.worldQuery.clear();
    this.resetSessionState(this.session,'epoch');
    this.emit('epoch',epoch);
    this.ledger.reset();
    const s=this.session;
    if (!s) return;
    clearTimeout(s.authTimer); s.authTimer=null;
    if (!s.bot) s.controller.abort(interrupted());
    s.gate?.reject(error(E.EPOCH_STALE,'Spawn generation changed.'));
    s.gate=null;
  }
  setAutonomyStack(stack, stopLatch = null, { arbiter = null, isForegroundActive = null } = {}) {
    if (!stack) return;
    this.autonomy=stack;
    this._sharedAutonomyBound=true;
    if (stopLatch) this.stopLatch=stopLatch;
    if (arbiter!==undefined && arbiter!==null) this._hostArbiter=arbiter;
    if (isForegroundActive!==undefined && isForegroundActive!==null) this._isForegroundActive=isForegroundActive;
    if (this.profile?.name && !stack._worldProfile) stack._worldProfile=this.profile.name;
    if (this.profile?.baseAnchor && !stack.getAnchor?.(ANCHOR_KINDS.BASE)) {
      stack.setAnchor?.(ANCHOR_KINDS.BASE,{
        ...this.profile.baseAnchor,
        worldProfile:this.profile.name,
        dimension:this.profile.baseAnchor.dimension ?? 'overworld',
        source:'profile',
      });
    }
    if (this.epoch!==stack.epoch) {
      stack.setEpoch?.(this.epoch);
      stack.clearUnreachableCache?.();
    }
    if (this._fallWaterReflexEnabled) stack.setFallWaterReflex?.(true);
    stack.ensureSlotRules?.();
  }
  get stopGeneration(){return this.stopLatch.stopGeneration;}
  setStopGeneration(gen,sampleAt=Date.now()) {
    if(!Number.isSafeInteger(gen)||gen<this.stopLatch.stopGeneration)return;
    if(gen>this.stopLatch.stopGeneration){
      this.stopLatch.stop(sampleAt);
      this.stopLatch.stopGeneration=gen;
    }
    if(gen>(this._appliedStopGen??0)){
      this._appliedStopGen=gen;
      this.session?.fallWater?.interrupt('stop_latch');
      this.autonomy.clearAnchor(ANCHOR_KINDS.WORK);
      this.autonomy.clearReturnIntent();
      if(this.session){
        this._cancelSmoothGaze(this.session);
        this.session.foregroundAnchors.length=0;
        this.session.attributedDrops?.clear();
      }
    }
  }
  setAutonomyPolicy({autoDefend,fallWaterReflex=false}={}) {
    this.autoDefend=autoDefend!==false;
    this._fallWaterReflexEnabled=fallWaterReflex===true;
    this.autonomy.setFallWaterReflex(fallWaterReflex);
    if(!this.autonomy.fallWaterReflex)this.session?.fallWater?.interrupt('policy_disabled');
  }
  bind(s,bot) {
    const on=(emitter,type,fn,prepend=false) => {
      if (!emitter || typeof emitter.on!=='function') return;
      const handler=(...args) => { if (this.session===s && !s.ended) fn(...args); };
      const shouldPrepend=prepend===true || prepend?.prepend===true;
      if (shouldPrepend && typeof emitter.prependListener==='function') emitter.prependListener(type,handler);
      else emitter.on(type,handler);
      s.removers.push(()=>emitter.off?.(type,handler));
    };
    installDismountFix(bot);
    this._wrapBotGenericPlace(bot);
    if (!bot.dig763 && typeof bot.dig!=='function') {
      installDig763(bot,{
        ledger:this.ledger,
        body:this,
        getEpoch:()=>this.epoch,
        getDimension:()=>this.dimension(),
        sequenceCounter:s.sequenceCounter,
        ...(Number.isFinite(this.verifier?.digConfirmTimeoutMs) && { confirmTimeoutMs:this.verifier.digConfirmTimeoutMs }),
      });
    }
    if (bot.dig763?.destroy) s.removers.push(()=>bot.dig763?.destroy?.());
    if (typeof bot.setControlState==='function') {
      const rawSetControlState=bot.setControlState.bind(bot);
      const trackedSetControlState=(keyName,state)=>{
        if (state) this._activeControlKeys.add(keyName);
        else this._activeControlKeys.delete(keyName);
        return rawSetControlState(keyName,state);
      };
      bot.setControlState=trackedSetControlState;
      s.removers.push(()=>{ if (bot.setControlState===trackedSetControlState) bot.setControlState=rawSetControlState; });
    }
    if (typeof bot._client?.write==='function') {
      const rawWrite=bot._client.write.bind(bot._client);
      const gatedWrite=(type,data,...rest)=>{
        if(s.fallWater.sending)return s.fallWater.write(rawWrite,type,data,rest);
        if (type==='window_click') {
          const isSyncProbe=data?.slot===-999 && data?.mode===5 && data?.stateId===-1;
          const expectedWindowId=bot.currentWindow?.id ?? 0;
          const spawnAllowed=s.allowSpawnSync && !this.controls.signal.aborted && data?.windowId===0;
          const write=s.activeWrite;
          const writeAllowed=Boolean(write && !write.signal.aborted && write.epoch===this.epoch && !this.controls.signal.aborted);
          if (this.session!==s || s.ended || data?.windowId!==expectedWindowId || (!spawnAllowed && !writeAllowed)) {
            if (!isSyncProbe && s.activeWindowClick) s.activeWindowClick.blocked=true;
            return false;
          }
          if (!isSyncProbe) {
            const pin=s.activeWindowClick;
            if (!pin) return false;
            if (pin.blocked || pin.pendingOpen || pin.closed) {
              pin.blocked=true;
              return false;
            }
            const liveWin=bot.currentWindow ?? bot.inventory;
            const sameWindow=pin.isPlayer ? !bot.currentWindow : bot.currentWindow===pin.window;
            const sameGen=this.ledger.windowGeneration===pin.generation;
            if (liveWin!==pin.window || !sameWindow || !sameGen || data?.windowId!==pin.windowId) {
              pin.blocked=true;
              return false;
            }
            const hadSent=pin.sent;
            pin.sent=true;
            if (data?.slot===0) pin.armResult?.();
            const sent=rawWrite(type,data,...rest);
            if (sent===false) { pin.sent=hadSent;pin.blocked=true; }
            return sent;
          } else if (s.activeSyncWindow) {
            const syncPin=s.activeSyncWindow;
            const liveWin=bot.currentWindow ?? bot.inventory;
            const sameWindow=syncPin.isPlayer ? !bot.currentWindow : bot.currentWindow===syncPin.window;
            const sameGen=this.ledger.windowGeneration===syncPin.generation;
            if (liveWin!==syncPin.window || !sameWindow || !sameGen || data?.windowId!==syncPin.windowId) {
              return false;
            }
          }
        } else if (type==='close_window') {
          const expectedWindowId=bot.currentWindow?.id ?? 0;
          const write=s.activeWrite;
          const writeAllowed=Boolean(write && !write.signal.aborted && write.epoch===this.epoch && !this.controls.signal.aborted);
          const cleanupAllowed=s.closingWindowId!=null && data?.windowId===s.closingWindowId;
          const tracker=s.closingWindowTracker;
          const idMatches=data?.windowId===expectedWindowId || (cleanupAllowed && !bot.currentWindow);
          if (this.session!==s || s.ended || !idMatches || (!writeAllowed && !cleanupAllowed)) {
            if (tracker) { tracker.sawWrite=true; tracker.failed=true; }
            return false;
          }
          const pin=s.activeWindowClick;
          if (pin && !pin.pendingOpen && !pin.blocked && !pin.isPlayer && data?.windowId===pin.windowId && bot.currentWindow===pin.window) {
            pin.clientClosed=true;
          }
          let sent;
          try { sent=rawWrite(type,data,...rest); }
          catch (err) {
            if (tracker) { tracker.sawWrite=true; tracker.failed=true; }
            throw err;
          }
          if (tracker) {
            tracker.sawWrite=true;
            if (sent===false) tracker.failed=true;
          }
          return sent;
        }
        return rawWrite(type,data,...rest);
      };
      s.gatedWrite=gatedWrite;
      bot._client.write=gatedWrite;
      s.removers.push(()=>{ if (bot._client.write===gatedWrite) bot._client.write=rawWrite; if (s.gatedWrite===gatedWrite) s.gatedWrite=null; });
    }
    const event=(type,payload) => this.emit(type,{ epoch:this.epoch,...payload });
    const completeAuth=()=>{
      if (!s.authPending) return;
      s.authPending=false;
      clearTimeout(s.authTimer); s.authTimer=null;
      this.emit('auth',{ epoch:this.epoch,state:'authenticated' });
      this.armSpawn(s);
    };
    on(bot._client,'session',completeAuth);
    on(bot._client,'connect',completeAuth);
    on(bot,'connect',completeAuth);
    on(bot,'login',completeAuth);
    on(bot._client,'error',err=>{
      const raw=err instanceof Error ? err.message : String(err ?? 'client error');
      const code=typeof err?.code==='string' && err.code.length ? `${err.code}: ` : '';
      const clean=raw.replace(/\s+/g,' ').trim() || 'client error';
      console.warn(`[mineflayer:_client] ${code}${clean}`.slice(0,256));
    });
    for (const type of ['error','kicked','end']) on(bot,type,reason=>{
      const wasAuth=s.authPending;
      s.authPending=false;
      clearTimeout(s.authTimer); s.authTimer=null;
      s.ended=true;
      s.fallWater.interrupt(type);
      if (wasAuth) s.gate?.reject(error(E.AUTH_FAILED,`Microsoft sign-in failed (${type}): ${reason instanceof Error ? reason.message : String(reason)}`));
      else s.gate?.reject(error(E.NOT_CONNECTED,`Bot ${type}: ${String(reason)}`));
      this.ledger.reset();
      event('lifecycle',{ type,reason });
    });
    const sendReflex=()=>this.observeReflex(s,bot,Date.now(),event,{ forceEval:true });
    const readWorldName=packet=>{
      const raw=packet?.worldState?.worldName ?? packet?.worldName ?? null;
      return typeof raw==='string' && raw.length ? raw.replace(/^minecraft:/,'') : null;
    };
    on(bot._client,'login',packet=>{
      s.fallWater.reset('login');
      resetAir(s);
      s.dimensionTypes=readDimensionTypes(packet.dimensionCodec);
      joinedDimension(packet);
      if(packet.dimensionCodec)s.damageKinds=damageKinds(packet.dimensionCodec);
      const levelId=readWorldName(packet);
      if(levelId)s.levelId=levelId;
    },true);
    on(bot._client,'respawn',packet=>{
      s.fallWater.reset('respawn');
      joinedDimension(packet);
      const levelId=readWorldName(packet);
      if (s.levelId && levelId && levelId!==s.levelId) s.respawnLevelChanged=true;
      if (levelId) s.levelId=levelId;
      const last=packet?.death, pos=point(last?.location), dimension=dimensionName(last?.dimensionName);
      if (pos && dimension) {
        const prior=s.lastDeathHint;
        const at=s.pendingDeathAt ?? (prior?.dimension===dimension && samePoint(prior.pos,pos) ? prior.at : null);
        s.lastDeathHint=deathHint(pos,dimension,at,'respawn_packet');
      }
      s.pendingDeathAt=null;
    },true);
    function joinedDimension(packet) {
      const state=packet.worldState??packet, type=state.worldType??state.dimension;
      s.dimensionType=typeof type==='string'?type.replace(/^minecraft:/,''):null;
      s.fallWaterLevel=readWorldName(packet);
      const meta=s.dimensionTypes.get(s.dimensionType)??null;
      s.dimensionMeta=meta;
      s.ultrawarm=meta?.ultrawarm??null;
    }
    on(bot,'game',()=>{
      const meta=bot.game?.dimension===s.dimensionType ? (s.dimensionTypes.get(s.dimensionType)??null) : null;
      s.dimensionMeta=meta;
      s.ultrawarm=meta?.ultrawarm??null;
    });
    on(bot._client,'player_info',p=>s.fallWater.ping(p,Date.now()));
    on(bot,'entityHurt',(victim,source)=>{
      if (victim===bot.entity) this.markRelated(source);
      else if (source===bot.entity) this.markRelated(victim);
    });
    on(bot._client,'damage_event',p=>{
      const own=bot.entity?.id, cause=sourceId(p.sourceCauseId), direct=sourceId(p.sourceDirectId), type=s.damageKinds.get(p.sourceTypeId);
      const now=Date.now();
      s.entityLastDamageAt.set(p.entityId,now);
      s.lastDamageEventAt=now;
      if(own!=null && p.entityId===own) {
        s.lastDamageSourceId=cause;
        s.lastDamageSourceAt=cause!=null ? now : null;
        s.lastDamageType=type??null;
        s.lastDamageTypeAt=type ? now : null;
        if(cause!=null && cause!==own) {
          s.entityLastDamageAt.set(cause,now);
          const attacker=bot.entities[cause];
          if(attacker){s.attackers.set(cause,{entity:attacker,at:now});this.markRelated(attacker);}
        }
      }
      // For melee, both IDs must identify this bot. Animations without a
      // source are useful for display, never for attribution.
      const rangedType=RANGED_DAMAGE_TYPES.has(type);
      const attributable=own!=null&&cause===own&&direct===own&&type==='player_attack';
      const effCause=rangedType ? cause : (attributable ? own : (cause===own ? null : cause));
      const effDirect=rangedType ? direct : (attributable ? own : (direct===own ? null : direct));
      s.combat?.tracker.onDamageEvent({
        epoch:this.epoch,targetId:p.entityId,targetUuid:bot.entities[p.entityId]?.uuid,
        causeId:effCause,directId:effDirect,damageType:type,validAttackTypes:meleeTypes,
      });
      if (rangedType && !s.combat) {
        s.shotTracker?.matchDamageEvent?.({
          epoch:this.epoch,
          targetId:p.entityId,
          targetUuid:bot.entities[p.entityId]?.uuid,
          causeId:effCause,
          directId:effDirect,
          damageType:type,
          shooterEntityId:own,
        });
      }
      if(p.entityId===own)sendReflex();
    });
    on(bot._client,'entity_status',p=>{
      if(p.entityStatus===3)s.combat?.closed.add(p.entityId);
      s.combat?.tracker.onEntityStatus({epoch:this.epoch,entityId:p.entityId,
        entityUuid:bot.entities[p.entityId]?.uuid,status:p.entityStatus});
    });
    const readDropInfo=e=>{
      if(!e || e.name!=='item' || e.isValid===false || !e.position)return null;
      const metaIx=typeof bot.registry?.supportFeature==='function'?bot.registry.supportFeature('metadataIxOfItem'):null;
      if(e.metadata && metaIx!=null && !e.metadata[metaIx])return null;
      const dropped=e.getDroppedItem?.();
      if(!dropped?.name)return null;
      return {id:e.id,uuid:e.uuid??null,item:dropped.name,count:dropped.count??1,variantKey:itemVariantKey(dropped),
        ...(dropped.count==null && {countKnown:false}),pos:xyz(e.position)};
    };
    const maybeAttributeDrop=drop=>{
      const anchor=this.foregroundAnchors(s,Date.now()).findLast(a=>
        (!a.itemNames || a.itemNames.has(drop.item)) && distance(drop.pos,a.targetPos)<=4);
      if(anchor)s.attributedDrops.set(drop.id,anchor);
    };
    const syncDropEntity=e=>{
      const drop=readDropInfo(e);
      if(!drop)return;
      const prev=s.trackedDrops.get(drop.id);
      if(!prev){
        drop.spawnSeq=++s.entitySpawnSeq;
        s.trackedDrops.set(drop.id,drop);
        maybeAttributeDrop(drop);
        event('drop',{type:'spawn',drop,inventorySeq:this.ledger.seq});
      } else if(distance(prev.pos,drop.pos)>1e-4 || prev.count!==drop.count || prev.item!==drop.item){
        drop.spawnSeq=prev.spawnSeq;
        s.trackedDrops.set(drop.id,drop);
        event('drop',{type:'move',drop,inventorySeq:this.ledger.seq});
      }
    };
    on(bot._client,'entity_metadata',p=>{
      if (!p || !Array.isArray(p.metadata)) return;
      const ownId=bot.entity?.id;
      const isOwn=ownId!=null && p.entityId===ownId;
      const entity=bot.entities?.[p.entityId] ?? (isOwn ? bot.entity : null);
      const entityName=entity?.name ?? (isOwn ? 'player' : null);
      if(entity?.name==='item') queueMicrotask(()=>{ if(this.session===s && !s.ended) syncDropEntity(entity); });
      const mKeys=(entityName && (bot.registry?.entitiesByName?.[entityName]?.metadataKeys ?? this.data.entitiesByName[entityName]?.metadataKeys)) ?? null;
      if (isOwn) {
        const absIdx=mKeys ? mKeys.indexOf('player_absorption') : 15;
        if (absIdx>=0) {
          const abs=p.metadata.find(m=>m.key===absIdx);
          if (abs!=null && Number.isFinite(abs.value)) s.absorption=Math.max(0,abs.value);
        }
      }
      const airIdx=mKeys ? mKeys.indexOf('air_supply') : 1;
      if (airIdx<0) return;
      const air=p.metadata.find(m=>m.key===airIdx);
      if (air==null || !Number.isFinite(air.value)) return;
      if (isOwn) {
        s.airSupply=Math.max(0,Math.round(air.value));
        s.suppressForeignBreath=null;
        bot.oxygenLevel=s.ownOxygenLevel=Math.round(s.airSupply/15);
      } else {
        // Mineflayer may emit breath for another entity and overwrite its global mirror.
        const foreign={ prevOxygen:this.ownOxygenLevel() };
        s.suppressForeignBreath=foreign;
        queueMicrotask(()=>{
          if (this.session===s && s.suppressForeignBreath===foreign) {
            bot.oxygenLevel=foreign.prevOxygen;
            s.suppressForeignBreath=null;
          }
        });
      }
    },true);
    const onAttributes=p=>{
      if (bot.entity?.id==null || p?.entityId!==bot.entity.id) return;
      for (const prop of p.properties ?? []) {
        const attrName=prop?.name ?? prop?.key;
        if (attrName==='minecraft:generic.attack_speed' || attrName==='generic.attack_speed') {
          s.attackSpeedAttr=computeAttributeValue(prop);
        }
      }
    };
    on(bot._client,'entity_update_attributes',onAttributes);
    on(bot._client,'update_attributes',onAttributes);
    const removed=(id,uuid)=>{
      s.attackers.delete(id);s.relatedEntityIds.delete(id);
      if(s.entitySpawnKeys.delete(id)) s.entitySpawnSeq++;
      s.cachedLosById.delete(id);s.entityLastDamageAt.delete(id);
      s.attributedDrops.delete(id);
      s.excludedDropIds.delete(id);
      this.autonomy?.clearDropBackoff?.(id);
      if(s.trackedDrops.has(id)){
        const drop=s.trackedDrops.get(id);
        s.trackedDrops.delete(id);
        event('drop',{type:'despawn',entityId:id,drop,inventorySeq:this.ledger.seq});
      }
      s.combat?.closed.add(id);
      s.combat?.tracker.onEntityRemoved({epoch:this.epoch,entityId:id,entityUuid:uuid});
    };
    on(bot,'entityGone',e=>removed(e.id,e.uuid));
    on(bot._client,'entity_destroy',p=>{for(const id of p.entityIds)removed(id,bot.entities[id]?.uuid);},true);
    on(bot,'entitySpawn',e=>{
      if(e?.id!=null) {
        const spawn=++s.entitySpawnSeq;
        s.entitySpawnKeys.set(e.id,e.uuid?`${e.id}:${e.uuid}`:`${e.id}:${spawn}`);
        s.cachedLosById.delete(e.id);
      }
      s.combat?.tracker.onEntitySpawned({epoch:this.epoch,entityId:e.id,entityUuid:e.uuid});
      if (e?.id!=null && (e.type==='projectile' || /arrow|trident|fireball|potion|firework/i.test(e.name ?? ''))) {
        const shooterId=e.shooterId ?? e.ownerId ?? (Number.isInteger(e.objectData) && e.objectData>0 ? e.objectData-1 : null);
        s.shotTracker?.onProjectileSpawned?.({ epoch:this.epoch,projectileId:e.id,projectileName:e.name ?? 'arrow',shooterId });
      }
      syncDropEntity(e);
    });
    on(bot,'entityUpdate',syncDropEntity);
    on(bot,'entityMoved',syncDropEntity);
    on(bot._client,'collect',p=>{
      const tracked=s.trackedDrops.get(p.collectedEntityId) ?? null;
      const e=bot.entities[p.collectedEntityId], name=safeDroppedItem(bot,e)?.name ?? tracked?.item ?? null;
      const selfCollect=p.collectorEntityId===bot.entity?.id;
      const now=Date.now(), count=Math.max(1,p.pickupItemCount??tracked?.count??1);
      if (p.collectedEntityId!=null) {
        const eventSeq=(s.collectEventSeq=(s.collectEventSeq??0)+1);
        const destMap=selfCollect ? s.collectedBySelf : s.collectedByOther;
        const otherMap=selfCollect ? s.collectedByOther : s.collectedBySelf;
        otherMap?.delete(p.collectedEntityId);
        if (destMap) {
          if (destMap.size>=128) destMap.delete(destMap.keys().next().value);
          destMap.set(p.collectedEntityId,{
            collectedEntityId:p.collectedEntityId,
            collectorEntityId:p.collectorEntityId,
            self:selfCollect,
            item:name,
            count,
            at:now,
            eventSeq,
          });
        }
      }
      this.autonomy?.clearDropBackoff?.(p.collectedEntityId);
      if(tracked || e?.name==='item'){
        s.trackedDrops.delete(p.collectedEntityId);
        s.attributedDrops.delete(p.collectedEntityId);
        event('drop',{type:'collect',entityId:p.collectedEntityId,collectorEntityId:p.collectorEntityId,
          self:selfCollect,item:name,...(p.pickupItemCount==null && {countKnown:false}),
          count:p.pickupItemCount??tracked?.count??1,drop:tracked,inventorySeq:this.ledger.seq});
      }
    });
    on(bot,'death',()=>{
      const pos=point(bot.entity?.position) ?? s.lastAlivePose;
      s.pendingDeathAt=Date.now();
      if (pos) s.lastDeathHint=deathHint(pos,dimensionName(bot.game?.dimension)??dimensionName(s.dimension),s.pendingDeathAt,'observed_pose');
      resetAir(s);
      s.fallWater.interrupt('death');s.ultrawarm=null;s.dimensionMeta=null;
      s.tactical=new TacticalContext();s.tacticalInputs=null;
      s._combatEpisodeStore=null;
      this.autonomy.clearAnchor(ANCHOR_KINDS.WORK);this.autonomy.clearReturnIntent();
      this.autonomy.setEpoch?.(this.epoch,'death');
      this._emitReadinessIfChanged('death');
      const hint=s.lastDeathHint;
      event('lifecycle',{type:'death',...(hint && {deathPos:hint.pos,deathDimension:hint.dimension,deathAt:hint.at,lastDeathHint:hint})});
    });
    on(bot,'respawn',()=>{
      const dimension=bot.game?.dimension;
      const type=(s.dimension && dimension!==s.dimension) || s.respawnLevelChanged ? 'dimension' : 'respawn';
      if (type==='dimension') s.navigationMemory.edges.clear();
      this.worldQuery.clear();
      this.resetSessionState(s,'respawn',{ dimension });
      if (this.createBotImpl===mineflayer.createBot || bot._client?.listenerCount?.('position')>0) {
        s.waitingPhysicsAfterRespawn=true;
      }
      this.ledger.reset();
      this.autonomy.setEpoch?.(this.epoch,type,{ respawnPos:bot.entity?.position ? xyz(bot.entity.position) : null });
      event('lifecycle',{ type,dimension,...(s.levelId && { levelId:s.levelId }),
        ...(s.lastDeathHint && {lastDeathHint:s.lastDeathHint}) });
      this._emitReadinessIfChanged(type);
      if (!s.gate) this.armSpawn(s);
    });
    on(bot,'spawn',()=>{
      if (s.authPending) completeAuth();
      if (!s.gate) this.armSpawn(s);
      // Keep self metadata received between respawn and the health/spawn packet.
      bot.oxygenLevel=s.ownOxygenLevel;
      s.dimension=bot.game.dimension;
      s.lastDamageSourceId=null;
      s.lastDamageSourceAt=null;
      s.lastDamageType=null;
      s.lastDamageTypeAt=null;
      s.damageTracker.reset(bot.health,bot.entity?.absorption??bot.absorption??s.absorption??0);
      s.gate.spawned=true; s.gate.spawnedAt=Date.now(); this.checkSpawn(s);
    });
    const onPhysicsReady=()=>{
      if (bot.health>0) s.lastAlivePose=point(bot.entity?.position);
      if (s.waitingPhysicsAfterRespawn) {
        s.waitingPhysicsAfterRespawn=false;
        this.checkSpawn(s);
      }
    };
    on(bot,'forcedMove',onPhysicsReady);
    on(bot,'forcedMove',()=>s.fallWater.reset('position_corrected'));
    on(bot,'physicsTick',onPhysicsReady);
    // 4.39's legacy chat pattern also matches formatted system text. Keep
    // packet provenance by object identity; never extract a user from system text.
    const playerMessages=new WeakMap();
    on(bot,'message',(message,position,sender)=>{
      if (position==='chat' && sender && message && typeof message==='object') playerMessages.set(message,sender);
    });
    on(bot,'chat',(name,text,_translate,message)=>{
      const uuid=bot.players[name]?.uuid ?? null;
      if (name===bot.username || (message && (!playerMessages.has(message) ||
          (uuid && playerMessages.get(message)!==uuid)))) return;
      event('chat',{ name,text,uuid });
    });
    on(bot,'health',()=>{
      const now=Date.now();
      this._recordDamageSample(s,bot,now);
      for (const [type,value,threshold] of [['low_food',bot.food,14],['low_health',bot.health,12]]) {
        if (value<=threshold && now-(s.warnings.get(type) ?? -Infinity)>=10000) {
          s.warnings.set(type,now); event('environment',{ type,text:`${type}: ${value}` });
        }
      }
      sendReflex();
    });
    on(bot,'breath',()=>{
      if (s.suppressForeignBreath) {
        const { prevOxygen }=s.suppressForeignBreath;
        s.suppressForeignBreath=null;
        bot.oxygenLevel=prevOxygen;
        return;
      }
      sendReflex();
    });
    on(bot._client,'update_time',packet=>{
      const age=toWorldAge(packet?.age);
      if (age==null) return;
      const now=Date.now(), prev=this.telemetryData.lastWorldTime;
      if (prev && age>prev.age && now>prev.at) {
        const tps=Math.min(20,((age-prev.age)*1000)/(now-prev.at));
        s.fallWater.tpsAt=now;
        this.telemetryData.serverTpsSamples.push(tps);
        if (this.telemetryData.serverTpsSamples.length>20) this.telemetryData.serverTpsSamples.shift();
      } else s.fallWater.tpsAt=null;
      this.telemetryData.lastWorldTime={ age,at:now };
    });
    const markWorldMutation=pos=>{
      const botPos=bot.entity?.position;
      if (botPos && pos && distance(pos,botPos)<=NEAR_WORLD_MUTATION_RADIUS) s.lastNearWorldMutationAt=Date.now();
      s.tactical.invalidate(pos);
    };
    const markChunkMutation=(cx,cz)=>{
      const botPos=bot.entity?.position;
      if (botPos) {
        const bcx=sectionCoord(botPos.x), bcz=sectionCoord(botPos.z);
        if (Math.abs(cx-bcx)<=NEAR_CHUNK_MUTATION_RADIUS && Math.abs(cz-bcz)<=NEAR_CHUNK_MUTATION_RADIUS) {
          s.lastNearWorldMutationAt=Date.now();
        }
      }
    };
    const syncPatched=new Map();
    let syncFlushScheduled=false;
    const noteSyncPatch=(k,stateId,source)=>{
      if (!syncFlushScheduled) {
        syncFlushScheduled=true;
        queueMicrotask(()=>{ syncPatched.clear(); syncFlushScheduled=false; });
      }
      syncPatched.set(k,{ stateId,source });
    };
    const patchWorldCell=(pos,stateId=undefined)=>{
      markWorldMutation(pos);
      this.containerMemory?.invalidatePos?.({ epoch:this.epoch,dimension:bot.game?.dimension ?? 'overworld',pos });
      if (typeof this.worldQuery.patchPos==='function') this.worldQuery.patchPos(pos,stateId);
      else this.worldQuery.invalidatePos(pos,stateId);
    };
    const block=(pos,stateId,{ skipPatch=false }={})=>{
      if (!skipPatch) {
        patchWorldCell(pos,stateId);
      }
      const def=bot.registry.blocksByStateId[stateId], name=def?.name;
      if (name) {
        const state=normalize(name), properties=blockProperties(def,stateId);
        const k=key(pos);
        s.fallWater.controller.serverBlock({epoch:this.epoch,dimension:bot.game.dimension,...xyz(pos),name,level:properties.level});
        if (!this.verifier?.isWriteLocked?.(k)) {
          this.verifier?.confirmGeometryCell?.(pos,{ epoch:this.epoch,dimension:bot.game.dimension });
        }
        s.projectedPlaces?._manualKeys?.delete(k);
        s.navigationMemory.serverBlock({epoch:this.epoch,pos,state,stateId,properties,dimension:bot.game.dimension});
        event('serverBlock',{ pos:xyz(pos),state,stateId,rawName:name,properties,dimension:bot.game.dimension });
      }
    };
    on(bot,'physicsTick',()=>{
      const now=Date.now();
      if (this.telemetryData.lastTickAt!==null) {
        this.telemetryData.tickDeltas.push(now-this.telemetryData.lastTickAt);
        if (this.telemetryData.tickDeltas.length>60) this.telemetryData.tickDeltas.shift();
      }
      this.telemetryData.lastTickAt=now;
      s.fallWater.tick(now);
      this._tickSmoothGaze(s,bot,now);
      this.observeReflex(s,bot,now,event);
    });
    on(bot._client,'block_change',p=>{
      this.telemetryData.blockPackets++;
      const k=p?.location ? key(p.location) : null;
      const seen=k ? syncPatched.get(k) : null;
      const alreadyPatched=Boolean(seen && seen.source==='update' && (seen.stateId===p.type || seen.stateId===undefined));
      if (k && !alreadyPatched) noteSyncPatch(k,p.type,'packet');
      block(p.location,p.type,{ skipPatch:alreadyPatched });
    });
    const parseMultiBlockRecords=(c,records)=>{
      const parsed=[];
      if (c && Array.isArray(records)) {
        for (const record of records) {
          const r=BigInt(record);
          const lx=Number((r>>8n)&15n), lz=Number((r>>4n)&15n), ly=Number(r&15n);
          parsed.push({
            lx,ly,lz,
            pos:{ x:c.x*16+lx, y:c.y*16+ly, z:c.z*16+lz },
            stateId:Number(r>>12n),
          });
        }
      }
      return parsed;
    };
    const patchMultiBlockPacket=(c,parsed)=>{
      if (!c) return;
      const unpatched=parsed.filter(r=>{
        const seen=syncPatched.get(key(r.pos));
        return !(seen && (seen.source==='update' || seen.source==='packet') && (seen.stateId===r.stateId || seen.stateId===undefined));
      });
      if (unpatched.length>0) {
        const si=this.worldQuery?.sectionIndex;
        if (si && typeof si.patchSectionBatch==='function') {
          const tables=getRegistryTables(bot.registry?.blocksByStateId ?? this.data.blocksByStateId,
            bot.registry?.blocksByName ?? this.data.blocksByName,this.data);
          si.patchSectionBatch(c.x,c.y,c.z,unpatched,tables);
        } else {
          this.worldQuery.invalidateSection(c.x,c.y,c.z);
        }
        for (const r of unpatched) noteSyncPatch(key(r.pos),r.stateId,'packet');
      } else if (parsed.length===0) {
        this.worldQuery.invalidateSection(c.x,c.y,c.z);
      }
    };
    const prePatchedMultiBlocks=new WeakMap();
    on(bot._client,'multi_block_change',pkt=>{
      const c=pkt?.chunkCoordinates;
      const parsed=parseMultiBlockRecords(c,pkt?.records);
      patchMultiBlockPacket(c,parsed);
      if (pkt && typeof pkt==='object') prePatchedMultiBlocks.set(pkt,parsed);
    },{ prepend:true });
    on(bot._client,'multi_block_change',pkt=>{
      this.telemetryData.blockPackets++;
      const c=pkt?.chunkCoordinates;
      const preParsed=pkt && typeof pkt==='object' ? prePatchedMultiBlocks.get(pkt) : null;
      if (preParsed) prePatchedMultiBlocks.delete(pkt);
      const parsed=preParsed ?? parseMultiBlockRecords(c,pkt?.records);
      if (c) {
        if (!preParsed || parsed.length>0) patchMultiBlockPacket(c,parsed);
        const now=Date.now();
        const botPos=bot.entity?.position;
        if (botPos && parsed.some(r=>distance(r.pos,botPos)<=NEAR_WORLD_MUTATION_RADIUS)) {
          s.lastNearWorldMutationAt=now;
        }
        const dim=bot.game?.dimension ?? 'overworld';
        for (const r of parsed) this.containerMemory?.invalidatePos?.({ epoch:this.epoch,dimension:dim,pos:r.pos });
      }
      for (const r of parsed) {
        if(c) s.tactical.invalidate(r.pos);
        block(r.pos,r.stateId,{ skipPatch:Boolean(c) });
      }
    });
    const purgeProjectedColumn=(cx,cz,unload=false)=>{
      if (unload) this.verifier?.clearChunk?.(cx,cz);
      s.projectedPlaces?.purgeColumn?.(cx,cz);
      s.tactical.invalidate({x:cx*16,z:cz*16},true);
    };
    on(bot._client,'unload_chunk',p=>{
      if(p && Number.isFinite(p.chunkX) && Number.isFinite(p.chunkZ)) {
        s.chunkEventSeq=(s.chunkEventSeq ?? 0)+1;
        markChunkMutation(p.chunkX,p.chunkZ);
        this.worldQuery.invalidateColumn(p.chunkX,p.chunkZ);
        this.containerMemory?.markStaleByChunk?.(p.chunkX,p.chunkZ,this.epoch,bot.game?.dimension ?? 'overworld');
        purgeProjectedColumn(p.chunkX,p.chunkZ,true);
      }
    });
    const onBlockUpdate=(a,b)=>{
      const p=b?.position??a?.position??(a&&Number.isFinite(a.x)?a:null);
      if(!p) return;
      const k=key(p), sid=b?.stateId;
      const seen=syncPatched.get(k);
      if (seen && seen.source==='packet' && (seen.stateId===sid || sid===undefined)) return;
      noteSyncPatch(k,sid,'update');
      patchWorldCell(p,sid);
    };
    const onColEvent=(corner,unload=false)=>{
      if(corner && Number.isFinite(corner.x) && Number.isFinite(corner.z)) {
        s.chunkEventSeq=(s.chunkEventSeq ?? 0)+1;
        const cx=Math.floor(corner.x/16), cz=Math.floor(corner.z/16);
        markChunkMutation(cx,cz);
        this.worldQuery.invalidateColumn(cx,cz);
        if (unload) this.containerMemory?.markStaleByChunk?.(cx,cz,this.epoch,bot.game?.dimension ?? 'overworld');
        purgeProjectedColumn(cx,cz,unload);
      }
    };
    on(bot,'blockUpdate',onBlockUpdate);
    on(bot,'chunkColumnLoad',corner=>onColEvent(corner,false));
    on(bot,'chunkColumnUnload',corner=>onColEvent(corner,true));
    for (const type of ['open_window','open_horse_window']) on(bot._client,type,p=>{
      this._cancelSmoothGaze(s);
      this.ledger.open(p.windowId);
      const abandoned=s.abandonedWindowOpen;
      if (abandoned && !s.expectingWindowOpen && Date.now()<=abandoned.expiresAt && abandoned.epoch===this.epoch) {
        s.abandonedWindowOpen=null;
        if (bot.currentWindow?.id===p.windowId) {
          this.closeWindowSafely(s,bot,bot.currentWindow);
        } else {
          s.closingOrphanWindow={ id:p.windowId, generation:this.ledger.windowGeneration, epoch:this.epoch, expiresAt:abandoned.expiresAt };
          this.closeAbandonedPacketWindow(s,bot,p.windowId);
        }
      }
    },true);
    on(bot._client,'craft_progress_bar',p=>{
      if (this.ledger.setWindowProperty(p.windowId, p.property, p.value)) {
        s.windowPropertyReceipt=(s.windowPropertyReceipt ?? 0)+1;
        this.emit('windowProperty',{ epoch:this.epoch,windowId:p.windowId,property:p.property,value:p.value,seq:s.windowPropertyReceipt });
      }
    });
    on(bot,'windowOpen',win=>{
      if (win===bot.currentWindow) this.ledger.bindWindow(win);
      if (!win || s.expectingWindowOpen) return;
      const now=Date.now();
      const abandonedMatch=Boolean(s.abandonedWindowOpen && now<=s.abandonedWindowOpen.expiresAt && s.abandonedWindowOpen.epoch===this.epoch);
      const orphanMatch=Boolean(s.closingOrphanWindow && win.id===s.closingOrphanWindow.id &&
        this.ledger.windowGeneration===s.closingOrphanWindow.generation &&
        s.closingOrphanWindow.epoch===this.epoch);
      if (abandonedMatch || orphanMatch) {
        if (abandonedMatch) s.abandonedWindowOpen=null;
        if (orphanMatch) s.closingOrphanWindow=null;
        const closed=this.closeWindowSafely(s,bot,win);
        if (!closed && typeof win.close!=='function' && typeof bot?.closeWindow!=='function') {
          if (!orphanMatch) this.closeAbandonedPacketWindow(s,bot,win.id);
          if (bot.currentWindow===win) {
            bot.currentWindow=null;
            this.ledger.close(win);
          }
        }
      }
    });
    on(bot,'windowClose',win=>this.ledger.close(win));
    for (const [type,bulk] of [['set_slot',false],['window_items',true]]) on(bot._client,type,packet=>{
      this.telemetryData.inventoryPackets++;
      const { inventory,armor,crafting }=this.ledger.apply(bot,packet,bulk);
      this.captureSlotPacket(s,bot,packet,bulk,inventory,armor,crafting);
      if(inventory) {
        const selected=handSlot(bot), item=this.ledger.item(selected);
        // Only a slot actually present in THIS inbound packet can witness a transform.
        if(selected!=null && (packet.windowId===0 && (bulk?packet.items.length>selected:packet.slot===selected) ||
          !bulk && packet.windowId===-2 && mapPlayerSetSlot(packet.slot)===selected))
          s.fallWater.controller.serverSlot({epoch:this.epoch,slot:selected,name:item?.name??null,count:item?.count??0});
      }
      if (inventory) event('serverInventory',{ seq:this.ledger.seq,dimension:bot.game.dimension });
      if (armor) event('serverEquipment',{ seq:this.ledger.armorSeq });
      if (bulk && packet.windowId===0 && s.gate) { s.gate.inventory=true; this.checkSpawn(s); }
    });
  }
  markRelated(entity) {
    const ids=this.session?.relatedEntityIds;
    if (!ids || entity?.id==null) return;
    ids.delete(entity.id); ids.set(entity.id,Date.now()+15000);
    if (ids.size>64) ids.delete(ids.keys().next().value);
  }
  ownOxygenLevel() {
    const s=this.session;
    if (!s) return null;
    return s.suppressForeignBreath
      ? (s.suppressForeignBreath.prevOxygen ?? s.ownOxygenLevel ?? null)
      : (s.ownOxygenLevel ?? s.bot?.oxygenLevel ?? null);
  }
  ownAirSupply(bot=this.bot) {
    const s=this.session;
    if (!s) return null;
    if (Number.isFinite(s.airSupply)) return s.airSupply;
    const ox=this.ownOxygenLevel();
    return Number.isFinite(ox) ? Math.max(0,ox)*15 : null;
  }
  _effectiveDamageSourceId(s,now=Date.now()) {
    return s?.lastDamageSourceId!=null && Number.isFinite(s.lastDamageSourceAt) && now-s.lastDamageSourceAt<=1000
      ? s.lastDamageSourceId
      : null;
  }
  _inferDamageCause(s,bot,now=Date.now()) {
    if (this._effectiveDamageSourceId(s,now)!=null) return null;
    const activeType=s?.lastDamageType && Number.isFinite(s?.lastDamageTypeAt) && now-s.lastDamageTypeAt<=1000
      ? s.lastDamageType
      : null;
    const typedDrown=activeType==='drown' || activeType==='drowning';
    if (activeType!=null && !typedDrown) return null;
    const air=this.ownAirSupply();
    if (bot?.entity?.position && (typedDrown || air!=null && air<=30)) {
      const motion=new Locomotion({t:this.terrain(),bot,source:this});
      if (isEyeSubmerged(motion.t,motion.eye())) return 'drowning';
    }
    return null;
  }
  _recordDamageSample(s,bot,now=Date.now()) {
    if (Number.isFinite(bot?.health) && s.damageTracker.lastHp!=null && bot.health>s.damageTracker.lastHp) {
      s.lastDamageSourceId=null;
      s.lastDamageSourceAt=null;
      s.lastDamageType=null;
      s.lastDamageTypeAt=null;
    }
    const absorption=bot?.entity?.absorption ?? bot?.absorption ?? s.absorption ?? 0;
    const loss=s.damageTracker.recordSample(bot?.health,absorption,now,this._effectiveDamageSourceId(s,now),this._inferDamageCause(s,bot,now));
    if (loss>0) {
      s.lastDamageSourceId=null;
      s.lastDamageSourceAt=null;
      s.lastDamageType=null;
      s.lastDamageTypeAt=null;
    }
    return absorption;
  }
  combatEntities(radius,bot=this.bot,checkSight=true,sharedGeometry=null,{sightFilter=null,rawEntities=null}={}) {
    const s=this.session, pose=this.workPose();
    const g=checkSight ? (sharedGeometry ?? new WorldGeometry(this.terrain().cached())) : null;
    const source=rawEntities ?? Object.values(bot.entities??{});
    return source.filter(e=>e!==bot.entity && e?.position && e.isValid!==false &&
      Number.isInteger(e.id) && distance(e.position,bot.entity.position)<=radius).map(e=>{
      const fusing=isCreeperFusing(e,this.data);
      const centerDistance=distance(e.position,bot.entity.position);
      const geom=g && (!sightFilter || sightFilter(e,centerDistance)) ? g.entityDistance(pose,e) : null;
      const spawnKey=s?.entitySpawnKeys.get(e.id) ?? (e.uuid?`${e.id}:${e.uuid}`:`${e.id}:${e.name??'entity'}`);
      const lastDamageAt=s?.attackers.get(e.id)?.at ?? s?.entityLastDamageAt.get(e.id) ?? null;
      const ranged=isRangedThreatEntity(e);
      const rangedLos=Boolean(geom && ranged && centerDistance<=24 && geom.visible);
      return {id:e.id,spawnKey,uuid:e.uuid,name:e.name,type:e.type,pos:xyz(e.position),width:e.width,height:e.height,
        isValid:true,fusing,lastDamageAt,isRanged:ranged,rangedLos,
        ...(e.equipment && { equipment:e.equipment }),...(e.heldItem && { heldItem:e.heldItem }),
        geometry:geom?{distance:geom.distance,centerDistance,visible:geom.visible,reachDistance:geom.distance}:{distance:centerDistance,centerDistance,visible:null,reachDistance:null},
        ...(geom&&{hasLineOfSight:geom.visible,reachDistance:geom.distance})};
    });
  }
  computeThreatSample(s,bot,now=Date.now(),{radius=24,geometry=null,threatsOverride=null,rawEntities=null,checkSight=true}={}) {
    const absorption=this._recordDamageSample(s,bot,now);
    const slotName=dest=>this.ledger.item(dest==='hand'?handSlot(bot):equipmentSlots[dest])?.name??null;
    const equipment={
      hand:slotName('hand'),offhand:slotName('off-hand'),
      head:slotName('head'),torso:slotName('torso'),legs:slotName('legs'),feet:slotName('feet'),
    };
    const attackSpeedAttr=s.attackSpeedAttr ?? computeAttributeValue(
      bot.entity?.attributes?.['minecraft:generic.attack_speed'] ?? bot.entity?.attributes?.['generic.attack_speed']
    );
    const weaponName=equipment.hand;
    const cooldownMs=resolveAttackCooldownMs(weaponName,attackSpeedAttr);
    const pose=this.workPose();
    const g=checkSight ? (geometry ?? new WorldGeometry(this.terrain().cached())) : null;
    const defs=this.data.entitiesByName;
    const recent=this.recentAttackers(s,bot,now);
    const allEntities=threatsOverride ?? this.combatEntities(radius,bot,checkSight,g,{
      sightFilter:e=>!isPlayerEntity(e) && !isNonCombatEntity(e) && (isHostileEntity(e,defs) || recent.has(e.id)),
    });
    const threats=allEntities
      .filter(e=>e && e.isValid!==false && !isPlayerEntity(e) && !isNonCombatEntity(e) && (isHostileEntity(e,defs) || recent.has(e.id)))
      .map(e=>({
        id:e.id,spawnKey:e.spawnKey??(e.uuid?`${e.id}:${e.uuid}`:`${e.id}:${e.name??'entity'}`),
        uuid:e.uuid??null,name:e.name,type:e.type,pos:e.pos,width:e.width,height:e.height,
        isValid:true,geometry:e.geometry??null,reachDistance:e.reachDistance,hasLineOfSight:e.hasLineOfSight,
        lastDamageAt:e.lastDamageAt??s.attackers.get(e.id)?.at??s.entityLastDamageAt.get(e.id)??null,
        fusing:Boolean(e.fusing),isRanged:Boolean(e.isRanged ?? isRangedThreatEntity(e)),rangedLos:Boolean(e.rangedLos),
      }));
    const projectiles=sampleHostileProjectiles(rawEntities ?? Object.values(bot.entities ?? {}),bot.entity.position,{ botEntityId:bot.entity?.id ?? null });
    const localSectionRev=this.worldQuery?.localSectionRev?.(bot.entity.position,1) ?? this.worldQuery?.sectionRev ?? 0;
    const baseSample=buildThreatSample({
      scope:{epoch:this.epoch,profile:this.profile.name,dimension:bot.game?.dimension??s.dimension??'overworld',
        sectionRev:this.worldQuery?.sectionRev??0,localSectionRev},
      sampleAt:now,stopGeneration:this.stopGeneration,pose,pos:xyz(bot.entity.position),
      hp:bot.health??20,absorption,food:bot.food??20,equipment,attributes:bot.entity?.attributes??null,
      shield:{equipped:this.ledger.item(45)?.name==='shield',raised:Boolean(s.shieldRaised)},
      weapon:{name:weaponName,slot:handSlot(bot),cooldownMs,attackSpeedAttr},
      damageWindow:s.damageTracker.snapshot(now),threats,projectiles,
    });
    const sample={
      ...baseSample,
      airSupply:this.ownAirSupply(bot),
      oxygenLevel:this.ownOxygenLevel(),
      rangedCount:baseSample.threats.filter(t=>t.isRanged || isRangedThreatEntity(t)).length,
    };
    s.lastThreatSample=sample;
    return sample;
  }
  recordForegroundAnchor(sessionOrOpts=null,botArg=null,optsArg={}) {
    const singleArg=botArg==null && sessionOrOpts!==this.session && (!sessionOrOpts || !('gate' in sessionOrOpts));
    const s=singleArg ? this.session : sessionOrOpts;
    const bot=singleArg ? s?.bot : botArg;
    const {targetPos=null,itemNames=null,provisional=false}=(singleArg ? sessionOrOpts : optsArg) ?? {};
    if(!s || !bot?.entity?.position)return;
    const motion=new Locomotion({t:this.terrain(),bot,source:this}), stance=motion.stance();
    if(!stance)return;
    if(!provisional && !stance.recenter && bot.entity.onGround!==false && !motion.waterCell() && !motion.hazard()) {
      this.autonomy.setAnchor(ANCHOR_KINDS.WORK,{pos:xyz(bot.entity.position),worldProfile:this.profile.name,
        dimension:bot.game.dimension,epoch:this.epoch,stopGeneration:this.stopGeneration,source:'work'});
    }
    const now=Date.now(), target=targetPos??stance;
    const anchors=this.foregroundAnchors(s,now).filter(a=>key(a.targetPos)!==key(target));
    anchors.push({pos:xyz(bot.entity.position),targetPos:xyz(target),itemNames:itemNames?new Set(itemNames):null,
      provisional:Boolean(provisional),at:now,epoch:this.epoch,stopGeneration:this.stopGeneration});
    s.foregroundAnchors=anchors.slice(-8);
  }
  foregroundAnchors(s,now) {
    return s.foregroundAnchors.filter(a=>a.epoch===this.epoch && a.stopGeneration===this.stopGeneration && now-a.at<=15000);
  }
  recentAttackers(s,bot,now) {
    for(const [id,hit] of s.attackers) if(now-hit.at>4000 || hit.entity!==bot.entities[id])s.attackers.delete(id);
    return new Set(s.attackers.keys());
  }
  currentHazard() {
    const s=this.session, bot=s?.bot;
    if(!s || s.ended || !s.gate?.done || !bot?.entity?.position || bot.health<=0)return null;
    return new Locomotion({t:this.terrain(),bot,source:this}).hazard();
  }
  hasActiveHazard(hazard) {
    const current=this.currentHazard();
    return Boolean(current && (!hazard || current===hazard));
  }
  activeLeash(bot=this.bot) {
    return this.autonomy.resolveActiveLeash({profile:this.profile.name,dimension:bot.game.dimension,
      epoch:this.epoch,stopGeneration:this.stopGeneration});
  }
  activeReflexOwner(s) {
    const arbiter=this.navigationPort?.fallWaterAuthority?.arbiter ?? this._hostArbiter;
    const lease=arbiter?.lease;
    const pausedLease=arbiter?.pausedLease;
    const hostFg=Boolean(this._isForegroundActive?.());
    if(lease?.epoch===this.epoch && !lease.signal.aborted) {
      return {
        activeSlotTier:lease.tier,
        activeSlotNonPreemptible:lease.nonPreemptible,
        foregroundActive:hostFg || lease.tier<=T.COGNITIVE_TASK,
      };
    }
    const input=s.activeWrite;
    const writeTier=input?.epoch===this.epoch && !input.signal.aborted ? input.tier??T.COGNITIVE_TASK : null;
    const pausedFg=Boolean(pausedLease?.epoch===this.epoch && !pausedLease.signal?.aborted && pausedLease.tier<=T.COGNITIVE_TASK);
    return {
      activeSlotTier:writeTier,
      foregroundActive:hostFg || pausedFg || (writeTier!=null && writeTier<=T.COGNITIVE_TASK),
    };
  }
  returnPending(bot) {
    if(this.stopLatch.halted)return false;
    const leash=this.activeLeash(bot);
    if(!leash)return false;
    const intent=this.autonomy._returnIntent;
    const sameIntent=intent?.anchorKind===leash.kind && intent.epoch===this.epoch &&
      intent.stopGeneration===this.stopGeneration && intent.dimension===bot.game.dimension;
    const outsideLeash=typeof this.autonomy.isWithinLeash==='function'
      ? !this.autonomy.isWithinLeash(bot.entity.position,leash)
      : distance(bot.entity.position,leash.pos)>(leash.radius??0);
    if (outsideLeash) {
      return Boolean(sameIntent || Number.isFinite(this.autonomy._lastThreatAt));
    }
    const range=Math.min(4,Math.max(1,Math.floor((leash.radius??0)*.25)||1));
    return Boolean(sameIntent && intent?.inProgress && distance(bot.entity.position,leash.pos)>range);
  }
  _planDrowningEscape(motion) {
    const {bot}=motion, items=this.authoritativeItems(bot);
    const airSupply=motion.airSupply(), oxygenLevel=motion.oxygenLevel();
    return planBreathEscape(motion.t.cached(),{
      ...this.workPose(), bot, onGround:bot.entity?.onGround!==false, airSupply, oxygenLevel,
    },{
      toolContext:{
        bot, items, airSupply, oxygenLevel,
        held:items.find(i=>i.slot===handSlot(bot) && i.name===bot.heldItem?.name) ?? null,
        helmetEffects:this.authoritativeItems(bot,5,6)[0]?.enchants ?? [],
        effects:bot.entity?.effects ?? {},
      },
      stopLatch:this.stopLatch,
      blockPolicy:this.navigationPort?.blockPolicy ?? this.blockPolicy,
      isProtectedCell:(p,dim)=>this.isProtectedCell(p,dim),
      worldProfile:this.navigationPort?.profile ?? this.profile.name,
      dimension:bot.game?.dimension ?? this.session?.dimension ?? 'overworld',
      mcData:bot.registry ?? this.data,
      dropNames:(n,it)=>this.dropNames(n,it),
    });
  }
  _sampleReflexMotion(motion) {
    // Share one search within this observation only. Pre-revoke and post-handover
    // samples (and the executor's own validation) still read the current world.
    let breath;
    const hazard=motion.hazard({breathPlan:()=>breath ??= this._planDrowningEscape(motion)});
    return {hazard,breath};
  }
  vitalExits(motion,hazard,breath) {
    const t=motion.t.cached(), origin=cell(motion.feet), bot=motion.bot;
    let plans=[];
    if(hazard==='drowning') {
      breath ??= this._planDrowningEscape(motion);
      plans=breath.candidates.length ? breath.candidates : (breath.ascentOnly ? [breath.ascentOnly] : []);
    } else {
      const excluded=new Set();
      for(let i=0;i<4;i++) {
        const exit=motion.findHazardExit(hazard,excluded);
        if(!exit || excluded.has(key(exit.pos)))break;
        excluded.add(key(exit.pos));
        plans.push({pos:{...exit.pos,y:exit.y},motion:exit.motion,route:[{...exit.pos,y:exit.y,motion:exit.motion}]});
      }
    }
    const dimension=bot.game.dimension, regionKey=dimension+'|'+regionOf(origin);
    return plans.map(plan=>{
      // Section revision is useful context, but only the voxels of this
      // outlet (including neighbouring fluid levels) reset its failure backoff.
      const readings=new Set(), signature=[];
      for(const p of [origin,...(plan.route ?? []),plan.pos])for(const d of [[0,-1,0],[0,0,0],[0,1,0],[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]]) {
        const q=offset(cell(p),...d), k=key(q);
        if(readings.has(k))continue;
        readings.add(k);
        const b=t.at(q);
        signature.push(k+':'+(b.stateId??b.name??'?'));
      }
      return {...plan,hazard,regionKey,...(hazard==='drowning' && {waterRegionKey:regionKey}),
        exitKey:key(cell(plan.pos)),stateSig:signature.join('|')};
    });
  }
  reflexObservation(candidates,s,bot,threatSample) {
    const pos=xyz(bot.entity.position), dimension=bot.game.dimension, profile=this.profile.name;
    const localSectionRev=threatSample.scope?.localSectionRev ?? this.worldQuery?.localSectionRev?.(pos,1) ?? this.worldQuery?.sectionRev ?? 0;
    Object.assign(candidates,{threatSample,pos,dimension,profile,
      localSectionRev,sectionRev:threatSample.scope?.sectionRev??this.worldQuery.sectionRev??0});
  }
  _canAuthorizeDigCell(pos,bot=this.bot) {
    const c=cell(pos);
    const dim=bot?.game?.dimension ?? this.session?.dimension ?? 'overworld';
    if (this.isProtectedCell(c,dim)) return false;
    const policies=[this.blockPolicy,this.navigationPort?.blockPolicy].filter(Boolean);
    for (const policy of policies) {
      const worldProfile=policy===this.navigationPort?.blockPolicy
        ? (this.navigationPort?.profile ?? this.profile.name)
        : this.profile.name;
      if (typeof policy.checkWrite==='function') {
        const v=policy.checkWrite({ action:'dig',worldProfile,dimension:dim,pos:c,isTargetEmpty:false });
        if (!v?.allowed) return false;
      }
    }
    return true;
  }
  proposeVital(candidates,motion,hazard,breath) {
    const [first,...alternates]=this.vitalExits(motion,hazard,breath);
    const air=motion.airSupply();
    const critical=hazard==='drowning' && Number.isFinite(air) && air<=45;
    if(first?.requiresDig) {
      const cPos=xyz(first.targetPos ?? first.pos);
      const digTimeout=Math.min(8000,Math.max(2500,Math.ceil(first.quote?.expectedMs ?? 2000)+1500));
      candidates.set(T.VITAL_ESCAPE,{
        id:'mc.dig',
        args:{ pos:cPos,autoApproach:(first.route?.length ?? 0)>0,collect:false,timeoutMs:digTimeout },
        hazard:'drowning',
        critical,
        category:first.category,
        kind:first.kind,
        postBreakVerification:first.postBreakVerification,
        safeOnly:false,
        exitKey:first.exitKey,
        regionKey:first.regionKey,
        waterRegionKey:first.waterRegionKey,
        stateSig:first.stateSig,
      });
      return;
    }
    if(first) {
      const {pos,exitKey,stateSig,regionKey,waterRegionKey,category}=first;
      candidates.set(T.VITAL_ESCAPE,{
        id:'mc.move',
        args:{to:pos,range:.5,route:'safe',maxBreak:0,maxPlace:0,timeoutMs:4000},
        hazard,
        critical,
        ...(category && { category }),
        safeOnly:true,
        exitKey,stateSig,regionKey,waterRegionKey,
        alternateExits:alternates.map(x=>({pos:x.pos,exitKey:x.exitKey,
          stateSig:x.stateSig,regionKey:x.regionKey,waterRegionKey:x.waterRegionKey})),
      });
      return;
    }
    if (hazard==='drowning') {
      const s=this.session, ox=motion.oxygenLevel();
      const now=Date.now();
      if (s && now-(s.lastVitalTrappedAt ?? -Infinity)>=VITAL_TRAPPED_THROTTLE_MS) {
        s.lastVitalTrappedAt=now;
        this.emit('vital_trapped',{ epoch:this.epoch,hazard:'drowning',oxygen:ox,pos:xyz(motion.feet) });
      }
    }
  }
  stampReflex(s,proposal,obs) {
    const {id,args,tier,epoch,stopGeneration,sampleAt,safeOnly,ruleId}=proposal;
    const stamped={id,args,tier,epoch,stopGeneration,sampleAt,safeOnly,ruleId,
      pos:obs.pos,dimension:obs.dimension,profile:obs.profile,sectionRev:obs.sectionRev,
      ...(obs.localSectionRev!==undefined && {localSectionRev:obs.localSectionRev}),
      ...(proposal.silent && {silent:true}),
      ...(proposal.urgent!==undefined && {urgent:Boolean(proposal.urgent)}),
      ...(proposal.bypassWorkLeash!==undefined && {bypassWorkLeash:Boolean(proposal.bypassWorkLeash)})};
    if (proposal.preferCover) stamped.preferCover=true;
    for(const field of ['hazard','critical','targetId','target','stateSig','regionKey','waterRegionKey','exitKey','alternateExits','item','radius','dropPos','emptySlots','dropSpawnKey','dropApproach','dropCapacity','escalationReason'])
      if(proposal[field]!=null)stamped[field]=proposal[field];
    if(Array.isArray(proposal.rangedOrigins) && proposal.rangedOrigins.length)
      stamped.rangedOrigins=proposal.rangedOrigins.map(p=>({ x:p.x,y:p.y,z:p.z }));
    const resolvedReason=proposal.escalationReason ?? proposal.reason;
    if(resolvedReason!=null)stamped.reason=resolvedReason;
    s.reflexProposals.push(stamped);
    if(s.reflexProposals.length>8)s.reflexProposals.shift();
    return stamped;
  }
  reflexContext(id,args,ctx={}) {
    const entries=this.session?.reflexProposals??[], gen=ctx.stopGeneration??this.stopGeneration;
    const recent=entry=>entry.id===id && entry.epoch===(ctx.epoch??this.epoch) && entry.stopGeneration===gen;
    const wantedExitKey=ctx.reflexExitKey ?? ctx.reflexIntent?.exitKey;
    if(wantedExitKey!=null) {
      const byExitKey=entries.findLast(entry=>recent(entry) && (!ctx.reflexHazard || entry.hazard===ctx.reflexHazard) && entry.exitKey===wantedExitKey);
      if(byExitKey)return byExitKey;
      for(const entry of entries.slice().reverse()) {
        if(!recent(entry) || (ctx.reflexHazard && entry.hazard!==ctx.reflexHazard))continue;
        const alt=entry.alternateExits?.find(e=>e.exitKey===wantedExitKey);
        if(alt)return {...entry,...alt,pos:entry.pos};
      }
      return {
        ...(ctx.reflexIntent && typeof ctx.reflexIntent==='object' ? ctx.reflexIntent : null),
        ...(ctx.reflexHazard && {hazard:ctx.reflexHazard,tier:T.VITAL_ESCAPE}),
        exitKey:wantedExitKey,
      };
    }
    const argTo=point(args?.to) ?? (args && !('awayFrom' in args) ? point(args) : null);
    const argAway=point(args?.awayFrom);
    const common=entries.findLast(entry=>{
      if(!recent(entry))return false;
      if(entry.args===args)return true;
      if(argTo || entry.args?.to)return samePoint(point(entry.args?.to),argTo);
      if(argAway || entry.args?.awayFrom)return samePoint(point(entry.args?.awayFrom),argAway);
      if(args?.entityId!=null && entry.args?.entityId!=null)return entry.args.entityId===args.entityId;
      return isDeepStrictEqual(entry.args,args);
    });
    if(common)return common;
    const pt=argTo;
    if(ctx.reflexHazard && pt)for(const entry of entries.slice().reverse()) {
      if(!recent(entry) || entry.hazard!==ctx.reflexHazard)continue;
      const alt=entry.alternateExits?.find(e=>e.exitKey===key(cell(pt)));
      if(alt)return {...entry,...alt,pos:entry.pos};
    }
    if(ctx.reflexHazard) {
      return {
        ...(ctx.reflexIntent && typeof ctx.reflexIntent==='object' ? ctx.reflexIntent : null),
        hazard:ctx.reflexHazard,
        tier:T.VITAL_ESCAPE,
      };
    }
    return ctx.reflexIntent && typeof ctx.reflexIntent==='object' ? ctx.reflexIntent : null;
  }
  _planDefense(s,bot,now,entities,recent,threatSample) {
    const pos=bot.entity.position, defs=this.data.entitiesByName;
    const qb=bot.quickBarSlot ?? 0;
    const cacheKey=`${this.ledger.seq}|${this.ledger.armorSeq}|${this.ledger.windowGeneration}|${qb}`;
    let defCache=s._defenseCache;
    if (!defCache || defCache.key!==cacheKey) {
      const slotItem=dest=>{
        const slot=dest==='hand' ? handSlot(bot) : equipmentSlots[dest];
        const li=this.ledger.item(slot);
        if (!li) return null;
        const bi=bot.inventory?.slots?.[slot];
        return bi?.name===li.name ? { ...li,...bi,slot } : { ...li,slot };
      };
      const equipment={
        head:slotItem('head'),torso:slotItem('torso'),legs:slotItem('legs'),feet:slotItem('feet'),
        offhand:slotItem('off-hand'),hand:slotItem('hand'),
      };
      const bagItems=this.authoritativeItems(bot,9,45);
      const armorUpgrade=chooseBetterArmor(bagItems,equipment);
      defCache=s._defenseCache={key:cacheKey,equipment,bagItems,armorUpgrade};
    }
    const {equipment,bagItems,armorUpgrade}=defCache;
    const episodeStore=s._combatEpisodeStore ??= createCombatEpisodeStore();
    const shieldCooldownMs=Math.max(0,SHIELD_REBLOCK_COOLDOWN_MS-(now-(s.lastShieldBlockEndAt ?? -Infinity)));
    const terrain=this.terrain().cached(), leash=this.activeLeash(bot);
    const kit=buildFullCombatKit({items:bagItems,equipment,foodsByName:this.data.foodsByName,
      shieldRaised:s.shieldRaised,shieldCooldownMs});
    const plan=evaluateDefenseIntent({
      threatSample,pos,terrain,liveEntities:bot.entities,entitiesByName:defs,
      kit,episodeStore,armorUpgrade,defensiveEditAllowance:this.profile?.defensiveEditAllowance??0,
      stepEvaluator:this.combatStepEvaluator,
      inside:p=>this.autonomy.isWithinLeash(p,leash),encounterDecision:s.combat?.preview?.(),
      now,items:bagItems,equipment,recentAttackers:recent,shieldCooldownMs,
      shieldRaisedAt:s.shieldRaisedAt,
      velocity:bot.entity.velocity,yaw:bot.entity.yaw,onGround:bot.entity.onGround,
      inWater:Boolean(bot.entity.isInWater || terrain.at(pos).isWater),airSupply:threatSample?.airSupply,
      recovering:this.autonomy.combatRecovering(this.epoch,this.stopGeneration),
    });
    const focus=plan.decision.target;
    if (focus?.los) {
      const e=entities.find(e=>e.id===focus.entity.id);
      if (e) e.hasLineOfSight=true;
    }
    return { plan,kit,threats:plan.decision.snapshot.contacts };
  }
  _applyDefensePlan(add,s,bot,plan,{entities,recent,threatSample,idleCheckpoint,foregroundActive,returning,kit}) {
    const pos=bot.entity.position;
    const foregroundCalmGate=e=>{
      if (!foregroundActive) return true;
      if (!e) return false;
      if (recent.has(e.id)) return true;
      if (e.name==='creeper' && (e.fusing || distance(e.pos,pos)<=6)) return true;
      const d=distance(e.pos,pos);
      if (e.isRanged || isRangedThreatEntity(e)) return d<=16 && e.hasLineOfSight===true;
      return d<=6 && e.hasLineOfSight===true;
    };
    const idleMaintenance=idleCheckpoint && !foregroundActive && !returning && !this.stopLatch.halted &&
      !s.activeWrite && !threatSample.damageWindow.totalLoss;
    if (plan.action==='shield_block') {
      add(T.THREAT_RESPONSE,'mc.use',{
        via:'held',hand:'off',gesture:'hold',holdMs:plan.holdMs??500,aim:plan.aim,
      },{urgent:true,safeOnly:true,reason:plan.reason,targetId:plan.targetId});
    } else if ((plan.disposition==='break_contact' || plan.disposition==='take_cover') && (plan.retreatTo || plan.awayFrom)) {
      add(T.THREAT_RESPONSE,'mc.move',{
        ...(plan.retreatTo ? {to:plan.retreatTo} : {awayFrom:plan.awayFrom,distance:8}),
        route:plan.defensiveEditAllowed?'wilderness':'safe',
        maxPlace:plan.defensiveEditAllowed?(this.profile?.defensiveEditAllowance??0):0,
      },{urgent:true,bypassWorkLeash:true,rangedOrigins:plan.rangedOrigins,
        preferCover:Boolean(plan.rangedOrigins?.length || plan.disposition==='take_cover'),reason:plan.reason,targetId:plan.targetId});
    } else if (plan.disposition==='equip_shield' && plan.slot!=null && !bot.currentWindow && !this.prepared && !s.combat) {
      const args={ slot:plan.slot,destination:'off-hand' };
      if (plan.reason==='ranged_need_shield') {
        add(T.THREAT_RESPONSE,'mc.equip',args,{ safeOnly:true,targetId:plan.targetId,reason:plan.reason });
      } else if (idleMaintenance || plan.decision.snapshot.contacts.length) {
        return { id:'mc.equip',args,extra:{ safeOnly:true,urgent:!idleMaintenance,reason:plan.reason,ruleId:'reflex_equip_shield' } };
      }
    }
    if (plan.disposition==='fight' && this.autoDefend && !s.combat) {
      const target=entities.find(e=>e.id===plan.targetId);
      if (target && !isPlayerEntity(target) && !isNonCombatEntity(target) &&
          (target.hasLineOfSight===true || recent.has(target.id)) && foregroundCalmGate(target)) {
        const rangedCapable=Boolean(kit.hasRangedWeapon && kit.hasAmmo);
        add(T.COMBAT_DEFENSE,'mc.attack',
          { entityId:target.id,target:target.name,mode:'auto',radius:Math.min(16,Math.max(3,Math.ceil(distance(pos,target.pos)+1))),
            maxHits:12,timeoutMs:8000 },
          { targetId:target.id,target:target.name,reason:plan.reason,...(rangedCapable && {rangedCapable:true}) });
      }
    } else if (plan.disposition==='equip_armor' && plan.slot!=null && idleMaintenance && !s.combat) {
      const dest=plan.equipSlot==='chest' ? 'torso' : plan.equipSlot;
      return {
        id:'mc.equip',
        args:{ item:plan.itemName ?? plan.name,slot:plan.slot,destination:dest },
        extra:{ safeOnly:true,urgent:false,reason:plan.reason,ruleId:'reflex_equip_armor' },
      };
    }
    return null;
  }
  resampleReflex(intent,ctx={}) {
    const s=this.session, bot=s?.bot;
    if(!s || s.ended || !s.gate?.done || !bot?.entity?.position || bot.health<=0)return null;
    const epoch=ctx.epoch ?? this.epoch;
    const stopGeneration=ctx.stopGeneration ?? this.stopGeneration;
    if(epoch!==this.epoch || stopGeneration!==this.stopGeneration)return null;
    const t=this.terrain(), motion=new Locomotion({t,bot,source:this}), feet=cell(bot.entity.position);
    if(!t.at(feet).loaded || !t.at(motion.eye()).loaded)return null;
    const now=Date.now();
    const geometry=new WorldGeometry(t.cached());
    const defs=this.data.entitiesByName, recent=this.recentAttackers(s,bot,now);
    const entities=this.combatEntities(24,bot,true,geometry,{
      sightFilter:e=>e.id===intent?.targetId || (!isPlayerEntity(e) && !isNonCombatEntity(e) && (isHostileEntity(e,defs) || recent.has(e.id))),
    });
    const threatSample=this.computeThreatSample(s,bot,now,{radius:24,geometry,threatsOverride:entities,checkSight:true});
    const candidates=new Map(), add=(tier,id,args,extra={})=>candidates.set(tier,{id,args,...extra});
    this.reflexObservation(candidates,s,bot,threatSample);
    const {hazard,breath}=this._sampleReflexMotion(motion);
    if(hazard) {
      this.proposeVital(candidates,motion,hazard,breath);
      if(!candidates.size)return null;
    } else {
      const pinnedTarget=intent?.targetId!=null ? entities.find(e=>e.id===intent.targetId) : null;
      if(intent?.targetId!=null && !pinnedTarget)return null;
      const {plan,kit}=this._planDefense(s,bot,now,entities,recent,threatSample);
      this._applyDefensePlan(add,s,bot,plan,{entities,recent,threatSample,kit});
    }
    const {accepted,proposal}=this.autonomy.evaluate({obs:candidates,epoch,stopGeneration,sampleAt:now,...this.activeReflexOwner(s)});
    if(!accepted || (proposal.tier!==T.THREAT_RESPONSE && proposal.tier!==T.VITAL_ESCAPE))return null;
    return this.stampReflex(s,proposal,candidates);
  }
  _canRunCosmeticGaze(s,bot,{ allowExpressLease=false }={}) {
    const lease=this._hostArbiter?.lease;
    const pausedLease=this._hostArbiter?.pausedLease;
    const leaseBlocks=Boolean(lease && !(allowExpressLease && lease.action==='express')) || Boolean(pausedLease);
    return Boolean(
      s && !s.ended && !this.stopLatch?.halted && bot?.entity?.position &&
      !bot.currentWindow && !s.combat && !s.activeWrite && !this.pending.size &&
      !this._activeControlKeys.size && !this._activeHold && !bot.targetDigBlock &&
      !this.prepared && !s.shieldRaised && !bot.entity.isInWater &&
      !leaseBlocks && !this._isForegroundActive?.()
    );
  }
  _cancelSmoothGaze(s=this.session) {
    if (s) s.gaze=null;
  }
  _stepCosmeticLook(bot,yaw,pitch) {
    if (!bot?.entity) return false;
    bot.entity.yaw=yaw;
    bot.entity.pitch=pitch;
    if (bot.physicsEnabled!==false && bot.physics && typeof bot.look==='function') {
      return true;
    }
    if (typeof bot._client?.write==='function') {
      bot._client.write('look',{ yaw:(Math.PI-yaw)*180/Math.PI,pitch:-pitch*180/Math.PI,onGround:!!bot.entity.onGround });
      return true;
    }
    if (typeof bot.look==='function') {
      Promise.resolve(bot.look(yaw,pitch,true)).catch(()=>{});
      return true;
    }
    return false;
  }
  _startSmoothGaze(s,bot,{ targetId=null,yaw=null,pitch=null,stepImmediately=false,allowExpressLease=false }={},now=Date.now()) {
    if (!this._canRunCosmeticGaze(s,bot,{ allowExpressLease })) return false;
    let tyaw=yaw, tpitch=pitch;
    if (targetId!=null) {
      const ent=bot.entities?.[targetId];
      if (!ent?.position) return false;
      const pt=vec(ent.position).offset(0,ent.eyeHeight ?? (ent.height ?? 1)*0.85,0);
      [tyaw,tpitch]=lookAngles(bot.entity,pt);
    }
    if (!Number.isFinite(tyaw) || !Number.isFinite(tpitch)) return false;
    s.gaze={ targetId,yaw:tyaw,pitch:tpitch,expiresAt:now+COSMETIC_GAZE_TTL_MS,allowExpressLease };
    if (stepImmediately) this._tickSmoothGaze(s,bot,now);
    return true;
  }
  _tickSmoothGaze(s,bot,now=Date.now()) {
    const gaze=s?.gaze;
    if (!gaze) return;
    if (!s.gate?.done || bot.health<=0 || !this._canRunCosmeticGaze(s,bot,{ allowExpressLease:Boolean(gaze.allowExpressLease) }) || now>=gaze.expiresAt) {
      s.gaze=null;
      return;
    }
    let tyaw=gaze.yaw, tpitch=gaze.pitch;
    if (gaze.targetId!=null) {
      const ent=bot.entities?.[gaze.targetId];
      if (!ent?.position || ent.isValid===false || distance(ent.position,bot.entity.position)>16) {
        s.gaze=null;
        return;
      }
      const pt=vec(ent.position).offset(0,ent.eyeHeight ?? (ent.height ?? 1)*0.85,0);
      [tyaw,tpitch]=lookAngles(bot.entity,pt);
      gaze.yaw=tyaw; gaze.pitch=tpitch;
    }
    const curYaw=bot.entity.yaw ?? 0, curPitch=bot.entity.pitch ?? 0;
    const dYaw=Math.atan2(Math.sin(tyaw-curYaw),Math.cos(tyaw-curYaw));
    const dPitch=tpitch-curPitch;
    if (Math.abs(dYaw)<=0.02 && Math.abs(dPitch)<=0.02) {
      this._stepCosmeticLook(bot,tyaw,tpitch);
      s.gaze=null;
      return;
    }
    const stepYaw=Math.max(-COSMETIC_GAZE_MAX_STEP_RAD,Math.min(COSMETIC_GAZE_MAX_STEP_RAD,dYaw));
    const stepPitch=Math.max(-COSMETIC_GAZE_MAX_STEP_RAD,Math.min(COSMETIC_GAZE_MAX_STEP_RAD,dPitch));
    const nextYaw=Math.atan2(Math.sin(curYaw+stepYaw),Math.cos(curYaw+stepYaw));
    const nextPitch=Math.max(-Math.PI/2,Math.min(Math.PI/2,curPitch+stepPitch));
    this._stepCosmeticLook(bot,nextYaw,nextPitch);
  }
  checkAmbienceEvents(s,bot,now,emit,playerEntries=null) {
    const amb=s.ambience;
    if (!amb) return;
    const weather=(bot.thunderState>0) ? 'thunder' : (bot.isRaining || bot.rainState>0) ? 'rain' : 'clear';
    if (amb.weather===undefined) {
      amb.weather=weather;
    } else if (weather!==amb.weather && now-amb.weatherAt>=5000) {
      const prev=amb.weather;
      amb.weather=weather;
      amb.weatherAt=now;
      emit('environment',{ type:'weather', weather, prev, text:`weather: ${prev} -> ${weather}` });
    }
    const dayPhase=dayPhaseFromTime(bot.time?.timeOfDay);
    if (dayPhase!=null) {
      if (amb.dayPhase===undefined) {
        amb.dayPhase=dayPhase;
      } else if (dayPhase!==amb.dayPhase && now-amb.dayPhaseAt>=10000) {
        const prev=amb.dayPhase;
        amb.dayPhase=dayPhase;
        amb.dayPhaseAt=now;
        emit('environment',{ type:'dayPhase', dayPhase, prev, timeOfDay:bot.time?.timeOfDay ?? null, text:`dayPhase: ${prev} -> ${dayPhase}` });
      }
    }
    const pos=bot.entity?.position;
    if (pos) {
      const seenNear=new Set();
      const players=playerEntries ?? Object.values(bot.entities ?? {});
      for (const entry of players) {
        const e=entry?.e ?? entry;
        if (!e || e===bot.entity || !e.position || e.isValid===false || !isPlayerEntity(e)) continue;
        const name=e.username ?? e.name ?? null;
        const uuid=e.uuid ?? (name ? bot.players?.[name]?.uuid ?? null : null);
        if (!this.ownerRegistry?.isOwner({ name, uuid })) continue;
        const oKey=uuid ?? name?.toLowerCase();
        if (!oKey) continue;
        const dist=entry?.d ?? distance(e.position,pos);
        if (dist<=12) {
          seenNear.add(oKey);
          const prev=amb.ownersInside.get(oKey);
          if (!prev?.inside) {
            amb.ownersInside.set(oKey,{ inside:true, lastOutsideAt:prev?.lastOutsideAt ?? now });
            const awayMs=prev ? now-prev.lastOutsideAt : Infinity;
            if (amb.tickCount>0 && awayMs>=90_000 && now-amb.ownerNearAt>=90_000) {
              amb.ownerNearAt=now;
              emit('environment',{ type:'owner_near', player:name, entityId:e.id, uuid, distance:Number(dist.toFixed(1)), text:`owner_near: ${name ?? oKey}` });
            }
          }
        } else if (dist>14) {
          const prev=amb.ownersInside.get(oKey);
          if (prev?.inside) amb.ownersInside.set(oKey,{ inside:false, lastOutsideAt:now });
        }
      }
      for (const [oKey,state] of amb.ownersInside) {
        if (state.inside && !seenNear.has(oKey)) {
          amb.ownersInside.set(oKey,{ inside:false, lastOutsideAt:now });
        }
      }
    }
    amb.tickCount++;
  }
  _tacticalRevision(s,bot,sectionRev=this.worldQuery.localSectionRev(bot.entity.position,1)) {
    return `${sectionRev}|${this.ledger.revision}|${s.entitySpawnSeq}`;
  }
  _sampleTactical(s,bot,t,now,threatSample,drops,sectionRev) {
    const dimension=this.dimension(), revision=this._tacticalRevision(s,bot,sectionRev);
    if (s.tactical.frame && s.tactical.frame.dimension!==dimension) s.tactical=new TacticalContext();
    if (!s.tactical.due(now,revision,ROUTINE_REFLEX_INTERVAL_MS)) return;
    s.tacticalInputs={threatSample,drops,spawnSeq:s.entitySpawnSeq,dimension};
    s.tactical.sample({epoch:this.epoch,dimension,now,entity:bot.entity,terrain:t,world:bot.world,
      query:this.worldQuery,ledger:this.ledger,data:this.data,drops,threatSample,revision,
      lastDeathHint:s.lastDeathHint,home:this.profile.home});
  }
  tacticalFrame() {
    const s=this.session, bot=s?.bot, input=s?.tacticalInputs;
    if (!s?.gate?.done || s.ended || s.waitingPhysicsAfterRespawn || bot.health<=0 ||
        !input || input.dimension!==this.dimension() || input.spawnSeq!==s.entitySpawnSeq) return null;
    if (s.tactical.dirty || s.tactical.revision!==this._tacticalRevision(s,bot))
      this._sampleTactical(s,bot,this.terrain().cached(),Date.now(),input.threatSample,input.drops);
    return s.tactical.read(this.epoch,input.dimension);
  }
  observeReflex(s,bot,now,emit,{ forceEval=false }={}) {
    if(!s.gate?.done || !bot.entity?.position || bot.health<=0)return;
    const t=this.terrain().cached(), motion=new Locomotion({t,bot,source:this}), feet=cell(bot.entity.position);
    if(!t.at(feet).loaded || !t.at(motion.eye()).loaded) {
      this._sampleTactical(s,bot,t,now,null,[]);
      return;
    }
    const defs=this.data.entitiesByName, recent=this.recentAttackers(s,bot,now);
    const botPos=bot.entity.position;
    const ownerPlayers=[];
    const rawWithin24=[];
    const playersWithin12=[];
    const dropsWithin6=[];
    let hasNearbyThreats=false;
    let hasNewCloseHostile=false;
    let hasNewFusingCreeper=false;
    const currentHostiles=new Set();
    const currentCloseHostiles=new Set();
    const currentFusingCreepers=new Set();
    for (const e of Object.values(bot.entities ?? {})) {
      if (!e || e===bot.entity || !e.position || e.isValid===false) continue;
      const isPlayer=isPlayerEntity(e);
      const d=distance(e.position,botPos);
      if (isPlayer) {
        if (d<=15) ownerPlayers.push({ e,d });
        if (d<=12 && Number.isInteger(e.id)) playersWithin12.push({ e,d });
      }
      if (!Number.isInteger(e.id) || d>24) continue;
      rawWithin24.push(e);
      if (!isPlayer && !isNonCombatEntity(e) && (isHostileEntity(e,defs) || recent.has(e.id))) {
        hasNearbyThreats=true;
        currentHostiles.add(e.id);
        if (!s._seenHostiles?.has(e.id)) hasNewCloseHostile=true;
        if (d<=8) {
          currentCloseHostiles.add(e.id);
          if (!s._seenCloseHostiles?.has(e.id)) hasNewCloseHostile=true;
        }
        if (isCreeperFusing(e,this.data)) {
          currentFusingCreepers.add(e.id);
          if (!s._seenFusingCreepers?.has(e.id)) hasNewFusingCreeper=true;
        }
      } else if (e.name==='item' && d<=6 && !s.excludedDropIds.has(e.id)) {
        const stack=safeDroppedItem(bot,e);
        if (stack?.name) {
          dropsWithin6.push({
            id:e.id,item:stack.name,count:stack.count??1,nbt:stack.nbt??null,
            distance:Number(d.toFixed(2)),spawnSeq:s.trackedDrops.get(e.id)?.spawnSeq,pos:xyz(e.position),
          });
        }
      }
    }
    this.checkAmbienceEvents(s,bot,now,emit,ownerPlayers);
    s._seenHostiles=currentHostiles;
    s._seenCloseHostiles=currentCloseHostiles;
    s._seenFusingCreepers=currentFusingCreepers;
    const {hazard,breath}=this._sampleReflexMotion(motion);
    const lastEval=s.lastReflexEvalAt;
    const sinceEval=lastEval==null ? Infinity : (now-lastEval);
    const vitalsChanged=bot.health!==s.lastReflexHealth || bot.food!==s.lastReflexFood || (bot.oxygenLevel ?? null)!==s.lastReflexOxygen;
    const damageBypass=(s.lastDamageEventAt ?? -Infinity)>(lastEval ?? -Infinity);
    const nearMutationBypass=(s.lastNearWorldMutationAt ?? -Infinity)>(lastEval ?? -Infinity);
    const spawnChanged=s.entitySpawnSeq!==s.lastReflexSpawnSeq;
    const sectionRevNow=this.worldQuery?.localSectionRev?.(botPos,1) ?? this.worldQuery?.sectionRev ?? 0;
    const sectionChanged=sectionRevNow!==s.lastReflexSectionRev;
    const playerGazePending=Boolean(s.gazeCandidate && !s.idleAloneSince && (now-s.gazeCandidate.since)>=300 &&
      (now-(s.lastGazeAt ?? -Infinity))>=2000 && s.gazeCandidate.player?.id!==s._lastProposedGazeId);
    if (!forceEval && !hazard && !vitalsChanged && !damageBypass && !nearMutationBypass && !sectionChanged &&
        !spawnChanged && !hasNewCloseHostile && !hasNewFusingCreeper && !playerGazePending && sinceEval>=0 && sinceEval<ROUTINE_REFLEX_INTERVAL_MS) {
      this._sampleTactical(s,bot,t,now,s.lastThreatSample,dropsWithin6,sectionRevNow);
      return;
    }
    s.lastReflexEvalAt=now;
    s.lastReflexHealth=bot.health;
    s.lastReflexFood=bot.food;
    s.lastReflexOxygen=bot.oxygenLevel ?? null;
    s.lastReflexSpawnSeq=s.entitySpawnSeq;
    s.lastReflexSectionRev=sectionRevNow;

    let cachedGeometry=null;
    const getGeometry=()=>cachedGeometry ??= new WorldGeometry(t);
    const sinceLastLos=now-(s.lastLosScanAt ?? -Infinity);
    const damageBypassLos=(s.lastDamageEventAt ?? -Infinity)>(s.lastLosScanAt ?? -Infinity);
    const nearMutation=(s.lastNearWorldMutationAt ?? -Infinity)>(s.lastLosScanAt ?? -Infinity);
    const losDue=hasNearbyThreats && (
      sinceLastLos>=250 ||
      now<(s.lastLosScanAt ?? -Infinity) ||
      damageBypassLos ||
      hasNewFusingCreeper ||
      (nearMutation && sinceLastLos>=150)
    );
    let entities;
    if (losDue) {
      const geometry=getGeometry();
      entities=this.combatEntities(24,bot,true,geometry,{
        rawEntities:rawWithin24,
        sightFilter:e=>!isPlayerEntity(e) && !isNonCombatEntity(e) && (isHostileEntity(e,defs) || recent.has(e.id)),
      });
      s.lastLosScanAt=now;
      s.cachedLosById.clear();
      for (const ent of entities) {
        if (ent.hasLineOfSight!==undefined) {
          s.cachedLosById.set(ent.id,{ visible:ent.hasLineOfSight, reachDistance:ent.reachDistance, rangedLos:ent.rangedLos });
        }
      }
    } else {
      const pose=this.workPose();
      entities=this.combatEntities(24,bot,false,null,{ rawEntities:rawWithin24 }).map(ent=>{
        const cached=s.cachedLosById.get(ent.id);
        if (cached) {
          return {
            ...ent,
            hasLineOfSight:cached.visible,
            reachDistance:cached.reachDistance,
            rangedLos:cached.rangedLos,
            geometry:{ ...ent.geometry, visible:cached.visible, reachDistance:cached.reachDistance },
          };
        }
        const liveEnt=bot.entities?.[ent.id];
        if (hasNearbyThreats && liveEnt && !isPlayerEntity(ent) && !isNonCombatEntity(ent) &&
            (isHostileEntity(ent,defs) || recent.has(ent.id)) && distance(ent.pos,botPos)<=16) {
          const los=getGeometry().entityDistance(pose,liveEnt);
          const rangedLos=isRangedThreatEntity(liveEnt) ? los.visible : undefined;
          s.cachedLosById.set(ent.id,{ visible:los.visible, reachDistance:los.distance, rangedLos });
          return {
            ...ent,
            hasLineOfSight:los.visible,
            reachDistance:los.distance,
            ...(rangedLos!==undefined && { rangedLos }),
            geometry:{ ...ent.geometry, visible:los.visible, reachDistance:los.distance },
          };
        }
        return ent;
      });
    }
    const threatSample=this.computeThreatSample(s,bot,now,{radius:24,geometry:cachedGeometry,threatsOverride:entities,rawEntities:rawWithin24,checkSight:false});
    this._sampleTactical(s,bot,t,now,threatSample,dropsWithin6,sectionRevNow);
    const candidates=new Map(), add=(tier,id,args,extra={})=>candidates.set(tier,{id,args,...extra});
    this.reflexObservation(candidates,s,bot,threatSample);
    const owner=this.activeReflexOwner(s);
    const foregroundActive=Boolean(owner.foregroundActive || (owner.activeSlotTier!=null && owner.activeSlotTier<=T.COGNITIVE_TASK));
    const returning=!foregroundActive && owner.activeSlotTier!==T.COGNITIVE_TASK && this.returnPending(bot);
    if(hazard) {
      this._cancelSmoothGaze(s);
      this.proposeVital(candidates,motion,hazard,breath);
    } else {
      const pos=bot.entity.position;
      const inWater=Boolean(bot.entity.isInWater || motion.waterCell());
      if (inWater) this._cancelSmoothGaze(s);
      const idleCheckpoint=!this.pending.size&&!bot.currentWindow&&!bot.targetDigBlock&&!this.prepared&&!s.shieldRaised;
      const urgentMaintenanceReady=!bot.currentWindow&&!this.prepared&&!s.combat;
      const { plan,kit,threats }=this._planDefense(s,bot,now,entities,recent,threatSample);
      const underThreat=plan.decision.impacts.length>0 || threats.some(c=>c.los || c.fuse?.active || recent.has(c.entity.id));
      const calmMaintenanceProposal=this._applyDefensePlan(add,s,bot,plan,{
        entities,recent,threatSample,idleCheckpoint,foregroundActive,returning,kit,
      });
      const takingUrgentDamage=threatSample.damageWindow.totalLoss>0 || recent.size>0 || bot.food<=0;
      const urgentEat=bot.food<=6 || (bot.health<=10 && bot.food<20) ||
        (bot.health<=12 && bot.food<=17 && takingUrgentDamage);
      const shouldProposeEat=foregroundActive
        ? urgentEat
        : (urgentEat || bot.food<(bot.health<20?18:16));
      const canEatNow=urgentEat
        ? urgentMaintenanceReady
        : (idleCheckpoint && !underThreat && !s.combat);
      let eatProposed=false;
      if(canEatNow && motion.stance() && shouldProposeEat) {
        const chosen=chooseFood(this.authoritativeItems(bot),this.data.foodsByName??{},{safeOnly:true});
        if(chosen) {
          add(T.BODY_MAINTENANCE,'mc.use',{via:'held',gesture:'hold',holdMs:1800,held:chosen.name},{
            ruleId:'reflex_eat',
            urgent:foregroundActive ? urgentEat : (urgentEat || bot.food<=6 || (bot.health<=10 && bot.food<20)),
          });
          eatProposed=true;
        }
      }
      if (!eatProposed && calmMaintenanceProposal && !candidates.has(T.BODY_MAINTENANCE)) {
        add(T.BODY_MAINTENANCE,calmMaintenanceProposal.id,calmMaintenanceProposal.args,calmMaintenanceProposal.extra);
      }
      const idleReady=idleCheckpoint&&!foregroundActive&&!returning&&!underThreat&&!inWater&&motion.stance()&&
        !s.activeWrite && !s.combat && !this.stopLatch.halted && !candidates.size &&
        !threatSample.threats.length && !threatSample.damageWindow.totalLoss;
      if (idleReady) candidates.idleChoices=(function* () {
        const anchors=this.foregroundAnchors(s,now);
        const priority=drop=>isHighValueDrop(drop.item) ? 0 : 1;
        dropsWithin6.sort((a,b)=>priority(a)-priority(b) || a.distance-b.distance || a.id-b.id);
        for(const drop of dropsWithin6){
          if(withinPickupBox(pos,drop.pos,bot.entity.width,bot.entity.height)) continue;
          const attributed=drop.distance<=3 && anchors.some(anchor=>
            (s.attributedDrops.get(drop.id)===anchor || (anchor.itemNames?.has(drop.item) && distance(drop.pos,anchor.targetPos)<=2.5)) &&
            distance(pos,anchor.pos??anchor.targetPos)<=3 && distance(drop.pos,anchor.targetPos)<=3);
          if(!isHighValueDrop(drop.item) && !attributed) continue;
          const dropCapacity=freeStorageFor(this.ledger,{...drop,name:drop.item},this.data);
          if(dropCapacity<drop.count) continue;
          const dropSpawnKey=s.entitySpawnKeys.get(drop.id)??drop.spawnSeq??drop.id;
          const dropApproach=dropApproachKey(t,pos,drop.pos);
          yield {
            id:'mc.move',
            args:{entityId:drop.id,route:'safe',maxBreak:0,maxPlace:0,timeoutMs:3000},
            targetId:drop.id,
            dropPos:drop.pos,
            dropSpawnKey,dropApproach,dropCapacity,
            item:drop.item,
            radius:attributed?3:6,
            safeOnly:true,
            ruleId:'idle_pickup',
          };
        }
        const pose=this.workPose();
        playersWithin12.sort((a,b)=>a.d-b.d);
        const sincePlayerLos=now-(s.lastPlayerLosScanAt ?? -Infinity);
        const playerNearMutation=(s.lastNearWorldMutationAt ?? -Infinity)>(s.lastPlayerLosScanAt ?? -Infinity);
        const playerLosDue=sincePlayerLos>=250 || now<(s.lastPlayerLosScanAt ?? -Infinity) || playerNearMutation;
        let player=null;
        let playerRayRan=false;
        for(const cand of playersWithin12){
          const candEntity=cand.e;
          let cached=!playerLosDue ? s.cachedLosById.get(candEntity.id) : null;
          if (!cached) {
            const los=getGeometry().entityDistance(pose,candEntity);
            cached={ visible:los.visible, reachDistance:los.distance };
            s.cachedLosById.set(candEntity.id,cached);
            playerRayRan=true;
          }
          if(!cached.visible)continue;
          player=candEntity;
          break;
        }
        if (playerLosDue || playerRayRan) s.lastPlayerLosScanAt=now;
        const prev=s.gazeCandidate;
        if(!player || !this.rawBlock(player.position)) {
          s.gazeCandidate=null;
          s.idleAloneSince ??= now;
          if (now-s.idleAloneSince>=8000 && now-(s.lastGazeAt ?? -Infinity)>=8000) {
            const dir=((s.curiositySeq=(s.curiositySeq ?? 0)+1)%2===0 ? 1 : -1)*0.45;
            const yaw=(bot.entity.yaw ?? 0)+dir;
            const pitch=Math.max(-0.3,Math.min(0.3,(bot.entity.pitch ?? 0)*0.5+0.05));
            yield {id:'mc.look',args:{yaw,pitch,instant:false},safeOnly:true,silent:true,ruleId:'idle_curiosity'};
          }
        } else {
          s.idleAloneSince=null;
          if(!prev || prev.player!==player || now-prev.seen>1500) {
            s.gazeCandidate={player,pos:xyz(player.position),since:now,seen:now};
          } else {
            prev.seen=now;
            prev.pos=xyz(player.position);
            const name=player.username??player.name;
            const eyePt=vec(player.position).offset(0,player.eyeHeight??1.62,0);
            const [targetYaw]=lookAngles(bot.entity,eyePt);
            const yawDiff=Math.abs(Math.atan2(Math.sin(targetYaw-(bot.entity.yaw??0)),Math.cos(targetYaw-(bot.entity.yaw??0))));
            if(now-prev.since>=300 && now-(s.lastGazeAt??-Infinity)>=2000 && typeof name==='string' &&
                /^[A-Za-z0-9_]{1,16}$/.test(name) && yawDiff>(Math.PI/15))
              yield {id:'mc.look',args:{entityId:player.id,instant:false},targetId:player.id,safeOnly:true,silent:true};
          }
        }
      }).call(this);
      else {
        s.idleAloneSince=null;
      }
    }
    const {accepted,proposal}=this.autonomy.evaluate({obs:candidates,epoch:this.epoch,
      stopGeneration:this.stopGeneration,sampleAt:now,...owner});
    this._emitReadinessIfChanged();
    if(!accepted)return;
    const {tier,id,args,stopGeneration,sampleAt,safeOnly}=proposal;
    const throttle=String(tier)+':'+(proposal.hazard ? [proposal.hazard,proposal.exitKey,proposal.stateSig].join(':') :
      proposal.ruleId==='idle_pickup' ? [proposal.dropSpawnKey,proposal.dropApproach,proposal.dropCapacity].join(':') :
      tier===T.THREAT_RESPONSE ? [id,proposal.reason,proposal.targetId].join(':') :
      args.target??args.entityId??(tier===T.IDLE_AUTONOMY?id:''));
    const last=s.lastSamples.get(tier), debounce=tier<=T.THREAT_RESPONSE?600:tier===T.COMBAT_DEFENSE?1000:(id==='mc.look'?2000:5000);
    if(last?.key===throttle && last.gen===stopGeneration && now-last.at<debounce)return;
    s.lastSamples.set(tier,{key:throttle,gen:stopGeneration,at:now});
    if(proposal.silent) {
      s.lastGazeAt=now;
      s._lastProposedGazeId=args.entityId ?? null;
      if (id==='mc.look' && this._hostArbiter) {
        this._startSmoothGaze(s,bot,{ targetId:args.entityId ?? null,yaw:args.yaw ?? null,pitch:args.pitch ?? null },now);
        return;
      }
    }
    const stamped=this.stampReflex(s,proposal,candidates);
    emit('reflex',{...stamped,threatSample,survival:tier<=T.COMBAT_DEFENSE?stamped:null,idle:tier>T.COMBAT_DEFENSE?stamped:null});
  }
  async disconnect() {
    const s=this.session;
    if (!s) return;
    this._cancelSmoothGaze(s);
    this._activeHold=null;
    this._activeControlKeys.clear();
    s.fallWater?.interrupt('disconnect');
    clearTimeout(s.authTimer); s.authTimer=null;
    s.controller.abort(interrupted()); s.gate?.reject(interrupted());
    this.controls.abort(interrupted()); this.controls=new AbortController();
    this.session=null;
    this.worldQuery.clear();
    this.containerMemory?.clearEpoch?.();
    this.autonomy.clearUnreachableCache();
    for (const off of s.removers) off();
    if (s.bot) {
      // A socket can still emit error while closing; no stale event reaches the driver.
      s.bot.on('error',()=>{}); s.bot.end();
    }
    this.ledger.reset();
    this.ledger.seenIds.clear();
    this.telemetryData.lastTickAt=null;
    this.telemetryData.lastWorldTime=null;
    this.telemetryData.serverTpsSamples=[];
  }

  telemetry() {
    const bot=this.session?.bot, connected=Boolean(bot && !this.session.ended);
    const deltas=this.telemetryData.tickDeltas;
    const sorted=deltas.length ? [...deltas].sort((a,b)=>a-b) : [];
    const avgMs=sorted.length ? Number((sorted.reduce((a,b)=>a+b,0)/sorted.length).toFixed(2)) : null;
    const p95Ms=sorted.length ? Number(sorted[Math.max(0,Math.ceil(sorted.length*0.95)-1)].toFixed(2)) : null;
    const clientPhysicsHz=avgMs && avgMs>0 ? Number((1000/avgMs).toFixed(1)) : null;
    const tpsSamples=this.telemetryData.serverTpsSamples;
    const serverTps=tpsSamples.length
      ? Number((tpsSamples.reduce((a,b)=>a+b,0)/tpsSamples.length).toFixed(1))
      : null;
    const estTps=serverTps ?? (clientPhysicsHz!==null ? Number(Math.min(20,clientPhysicsHz).toFixed(1)) : null);
    return {
      connected, tick_avg_ms:avgMs, tick_p95_ms:p95Ms, est_tps:estTps,
      server_tps:serverTps, client_physics_hz:clientPhysicsHz,
      ping_ms:connected ? (bot.player?.ping ?? null) : null,
      loaded_entities:connected ? Object.keys(bot.entities ?? {}).length : 0,
      block_packets:this.telemetryData.blockPackets,
      inventory_packets:this.telemetryData.inventoryPackets,
    };
  }

  get bot() {
    if (!this.session?.bot || this.session.ended) throw error(E.NOT_CONNECTED,'No connected bot.');
    return this.session.bot;
  }
  authoritativeCount(name,lastSlot=45) { return this.ledger.count(name,lastSlot); }
  authoritativeInventorySeq() { return this.ledger.seq; }
  slotSnapshot() {
    const slots=Array.from({length:OFFHAND_SLOT+1},(_,slot)=>{
      const item=this.ledger.item(slot);
      return item?{...structuredClone(item),slot}:null;
    });
    return {epoch:this.epoch,inventorySeq:this.ledger.seq,slots,dimension:this.session?.bot?.game?.dimension??null,
      stale:this.ledger.inventoryStateStale};
  }

  _recordOpenedContainerSnapshot(s, opened=s?.lastOpenedContainer, win=s?.bot?.currentWindow, active=this.ledger.current) {
    if (!opened || opened.epoch!==this.epoch) return null;
    if (!win || !active || active.window!==win || active.generation!==this.ledger.windowGeneration || !Array.isArray(active.containerSlots)) return null;
    if (opened.windowId!=null && active.id!==opened.windowId) return null;
    if (opened.generation!=null && active.generation!=null && opened.generation!==active.generation) return null;
    return this.containerMemory.recordSnapshot({
      epoch:this.epoch,
      dimension:opened.dimension ?? s?.bot?.game?.dimension ?? 'overworld',
      pos:opened.pos,
      partnerPos:opened.partnerPos ?? null,
      title:win.title ?? null,
      containerType:opened.block ?? win.type ?? null,
      slots:active.containerSlots,
      updatedAt:Date.now(),
    });
  }
  captureSlotPacket(s,bot,p,bulk,inventory,armor,crafting=false) {
    const owner=this.ledger.current, win=bot.currentWindow;
    const active=owner?.window===win && win!=null && owner.generation===this.ledger.windowGeneration ? owner : null;
    // Decode from the packet, never from the Mineflayer window prediction.
    const read=i=>decodeSlotStack(bot,i);
    const enrich=(slots,seq)=>{
      for(const [slot,row] of slots) {
        if(!row.name || row.seq!==seq)continue;
        const itemId=bot.registry.itemsByName[row.name]?.id;
        const decoded=read({present:true,itemId,itemCount:row.count,nbtData:row.nbt});
        if(decoded)slots.set(slot,{...row,...decoded});
      }
    };
    if(bot.registry.type==='pc' && typeof bot.registry.supportFeature==='function') {
      if(inventory)enrich(this.ledger.slots,this.ledger.seq);
      if(armor)enrich(this.ledger.armorSlots,this.ledger.armorSeq);
    }
    let observed=inventory || crafting || armor;
    let containerUpdated=false;
    if(bulk) {
      if(active && p.windowId===active.id && !active.needsContents && p.items.length===win.slots.length) {
        active.containerSlots=p.items.slice(0,win.inventoryStart).map(read);
        if(p.carriedItem!==undefined)active.cursor=read(p.carriedItem);
        else if(active.cursor===undefined)active.cursor=null;
        observed=true;
        containerUpdated=true;
      } else if(!win && p.windowId===0) {
        if(p.carriedItem!==undefined)s.playerCursor=read(p.carriedItem);
        else if(s.playerCursor===undefined)s.playerCursor=null;
        observed=true;
      }
    } else if(p.windowId===-1 && p.slot===-1) {
      if(active)active.cursor=read(p.item);
      else if(!win)s.playerCursor=read(p.item);
      observed=true;
    } else if(active && p.windowId===active.id && active.containerSlots && p.slot>=0 && p.slot<win.inventoryStart) {
      active.containerSlots[p.slot]=read(p.item);
      observed=true;
      containerUpdated=true;
    }
    if(containerUpdated)this._recordOpenedContainerSnapshot(s,s.lastOpenedContainer,win,active);
    if(observed)this.emit('inventoryReceipt',{epoch:this.epoch,seq:++s.slotReceipt,
      windowId:p.windowId,inventory,bulk,generation:this.ledger.windowGeneration});
  }

  inventoryWindow(window,op) {
    const {bot,epoch}=op, s=this.session, ledger=this.ledger, player=window===bot.inventory;
    const owner=player?null:ledger.current, generation=ledger.windowGeneration;
    const valid=()=>this.session===s && this.epoch===epoch && ledger.windowGeneration===generation && (player
      ? !bot.currentWindow : Boolean(owner && owner.window===window && ledger.current===owner && bot.currentWindow===window));
    const top=player?0:window.inventoryStart;
    const storageCount=STORAGE_SLOTS_END-STORAGE_SLOTS_START+1;
    return {window,valid,owner,player,top,op,s,generation,sent:false,
      slot:i=>player ? ledger.item(i)??null : i<top ? owner?.containerSlots?.[i]??null :
        i<top+storageCount ? ledger.item(STORAGE_SLOTS_START+i-top)??null : null,
      cursor:()=>(player?s.playerCursor:owner?.cursor)??null,
      initialized:()=>player?!ledger.inventoryStateStale:Boolean(owner?.containerSlots),
    };
  }
  async withPinnedWindowClick(scope,fn) {
    const s=scope.s ?? this.session, bot=scope.op?.bot ?? s?.bot;
    const pin={
      window:scope.window,
      isPlayer:scope.player,
      windowId:scope.player ? 0 : scope.window.id,
      generation:scope.generation ?? this.ledger.windowGeneration,
      blocked:false,
      sent:false,
    };
    const prev=s ? s.activeWindowClick : null;
    if (s) s.activeWindowClick=pin;
    const hadLastDigTime=Boolean(bot && Object.prototype.hasOwnProperty.call(bot,'lastDigTime'));
    const prevLastDigTime=bot?.lastDigTime;
    if (bot && prevLastDigTime!=null && Number.isFinite(prevLastDigTime) && (Date.now()-prevLastDigTime)<DIG_CLICK_TIMEOUT) {
      bot.lastDigTime=0;
    }
    try {
      return await fn(pin);
    } finally {
      if (bot && prevLastDigTime!==undefined) {
        if (hadLastDigTime) bot.lastDigTime=prevLastDigTime;
        else delete bot.lastDigTime;
      }
      if (pin.sent) {
        scope.sent=true;
        if (scope.op) scope.op._mutated=true;
      }
      if (s && s.activeWindowClick===pin) s.activeWindowClick=prev;
    }
  }
  async withDynamicWindowClick({ allowedType=null }={},op,fn) {
    const { bot }=op;
    if (bot.currentWindow) {
      if (allowedType && !allowedType.test(String(bot.currentWindow.type ?? ''))) {
        throw notSent(error(E.BODY_BUSY,'Unexpected window already open.'));
      }
      return this.withPinnedWindowClick(this.inventoryWindow(bot.currentWindow,op),fn);
    }
    const s=this.session;
    const pin={
      window:null,
      isPlayer:false,
      windowId:null,
      generation:null,
      pendingOpen:true,
      blocked:false,
      closed:false,
      clientClosed:false,
      sent:false,
    };
    const onWinOpen=win=>{
      if (!pin.blocked && !pin.window && (!allowedType || allowedType.test(String(win?.type ?? '')))) {
        if (win===bot.currentWindow) this.ledger.bindWindow(win);
        pin.window=win;
        pin.windowId=win.id;
        pin.generation=this.ledger.windowGeneration;
        pin.pendingOpen=false;
      } else {
        pin.blocked=true;
      }
    };
    const onWinClose=win=>{
      if (pin.window && win===pin.window) {
        pin.closed=true;
        if (!pin.clientClosed) pin.blocked=true;
      }
    };
    const prev=s ? s.activeWindowClick : null;
    if (s) s.activeWindowClick=pin;
    if (typeof bot.on==='function') {
      bot.on('windowOpen',onWinOpen);
      bot.on('windowClose',onWinClose);
    }
    try {
      return await fn(pin);
    } finally {
      const off=(ev,handler)=>{
        if (typeof bot.off==='function') bot.off(ev,handler);
        else bot.removeListener?.(ev,handler);
      };
      off('windowOpen',onWinOpen);
      off('windowClose',onWinClose);
      if (pin.sent) op._mutated=true;
      if (s && s.activeWindowClick===pin) s.activeWindowClick=prev;
    }
  }
  inventoryWaitMs(op,maximum=1100) {
    return Math.max(0,Math.min(maximum,(op.deadlineMs??Infinity)-performance.now()));
  }
  async inventoryEvidence(scope,check) {
    const {op,window,valid}=scope;
    if(valid() && check())return true;
    if(valid())await this.syncEvidence(window,op,this.inventoryWaitMs(op,700));
    return this.waitForCondition(op,()=>!valid() || check(),this.inventoryWaitMs(op,400),[[this,'inventoryReceipt'],
      [op.bot,'windowOpen'],[op.bot,'windowClose']]).then(()=>valid() && check());
  }
  async inventoryReady(scope) {
    const ready=()=>scope.initialized() && (scope.cursor()??null)===null && !scope.window.selectedItem;
    return this.inventoryEvidence(scope,ready);
  }
  async _pinAndSendWindowClick(scope,index,button,mode,onDispatch=null,onAccepted=null) {
    const {op}=scope;
    op.guard();
    await this.withPinnedWindowClick(scope,async pin=>{
      const declined=message=>pin.sent || scope.sent ? uncertain(null,message) : notSent(error(E.BODY_BUSY,message));
      const sent=dispatchInput(op,()=>{
        onDispatch?.();
        return op.bot.clickWindow(index,button,mode);
      });
      if(sent===false)throw declined('Inventory click was declined.');
      if (!pin.blocked || pin.sent) onAccepted?.();
      op._mutated=true;
      try {
        if (pin.blocked) this.track(sent);
        else await op.wait(sent);
      } finally {
        if (pin.blocked) throw declined('Inventory window changed during the click.');
      }
    });
    scope.sent=true;
    op.guard();
  }
  async inventoryClick(scope,index,button,mode,after,cursor,onDispatch) {
    const {op,window,s,valid}=scope;
    op.guard();
    if(!valid() || this.inventoryWaitMs(op)<=0) throw notSent(error(E.BODY_BUSY,'Inventory window changed before the click.'));
    if(index!==-999 && !sameStack(scope.slot(index),window.slots?.[index]??null) ||
       !sameStack(scope.cursor(),window.selectedItem??null))
      throw notSent(error(E.BODY_BUSY,'Inventory prediction disagrees with the current receipt.'));
    const at=s.slotReceipt;
    let mutation;
    await this._pinAndSendWindowClick(scope,index,button,mode,onDispatch,()=>{
      mutation=op.mutationRecord?.beginMutation?.({kind:'window_click',slot:index});
    });
    if(!await this.inventoryEvidence(scope,()=>s.slotReceipt>at && sameStack(scope.cursor(),cursor) &&
        (index===-999 || sameStack(scope.slot(index),after))))
      throw uncertain(null,'Inventory click did not receive the expected slot and cursor state.');
    if (mutation) op.mutationRecord?.confirmMutation?.(mutation);
  }
  async _dispatchRawWindowClick(scope,index,button,mode,onAccepted) {
    return this._pinAndSendWindowClick(scope,index,button,mode,null,onAccepted);
  }
  async moveInventoryStack(scope,from,to,count,source,target) {
    const { op, window, valid } = scope;
    const { bot } = op;
    const resultSlot=inferCraftingResultSlot(window,scope.player);
    if (resultSlot>=0 && from===resultSlot && source && count<source.count) {
      throw notSent(new ContractError(E.BODY_BUSY,'Result slot only supports full-stack atomic take.',{
        details:{ reason:'result_slot_atomic_take_only',dispatch:'notSent',effects:FX.CONFIRMED },
      }));
    }
    if(!sameStack(scope.slot(from),source) || !sameStack(scope.slot(to),target) || (scope.cursor()??null)!==null)
      throw notSent(error(E.BODY_BUSY,'Source, destination or cursor changed before transfer.'));
    if(!sameStack(scope.slot(from),window.slots?.[from]??null) || (window.selectedItem??null)!==null)
      throw notSent(error(E.BODY_BUSY,'Inventory prediction disagrees with the current receipt.'));

    const winType=String(window?.type ?? '').replace(/^minecraft:/,'');
    const containerBound=window.inventoryStart ?? 0;
    const isProcessingDest=!scope.player && PROCESSING_CONTAINERS.has(winType) && (to===0 || to===1);
    const isDrainingDest=!scope.player && DRAINING_CONTAINERS.has(winType) && to<containerBound;
    const trackDestWitness=isProcessingDest || isDrainingDest;
    const totalSlots=scope.player ? STORAGE_SLOTS_END+2 : (window.slots?.length ?? STORAGE_SLOTS_START+36);
    const beforeTo=target?.count??0;
    const beforeOutputCount=isProcessingDest && to===0 ? (scope.slot(2)?.count ?? 0) : 0;
    const beforeProps=new Map(scope.owner?.properties ?? []);
    const sourceKey=itemVariantKey(source);
    let evidenceArmed=false, sawFullDestIncrease=false, sawFuelIgnition=false;
    const onEvidenceSlot=()=>{
      if (!evidenceArmed || sawFullDestIncrease) return;
      const curTo=scope.slot(to);
      if (curTo && (curTo.count??0)>=beforeTo+count && itemVariantKey(curTo)===sourceKey) sawFullDestIncrease=true;
    };
    const onEvidenceProp=ev=>{
      if (!evidenceArmed || sawFuelIgnition || to!==1) return;
      if (ev?.epoch!==this.epoch || ev?.windowId!==window.id) return;
      const prevBurn=beforeProps.get(0)??0;
      if ((ev.property===0 && ev.value>prevBurn) || (prevBurn===0 && ev.property===1 && ev.value>0)) {
        sawFuelIgnition=true;
      }
    };
    if (trackDestWitness) {
      this.on('inventoryReceipt',onEvidenceSlot);
      if (isProcessingDest) this.on('windowProperty',onEvidenceProp);
    }
    const expectedFrom=withCount(source,source.count-count);
    const expectedTo=withCount(source,beforeTo+count);
    const moveVerified=()=>{
      if ((scope.cursor()??null)!==null || (window.selectedItem??null)!==null) return false;
      const afterFrom=scope.slot(from), afterTo=scope.slot(to);
      if (!sameStack(afterFrom,expectedFrom)) return false;
      if (!trackDestWitness) return sameStack(afterTo,expectedTo);
      const toCount=afterTo?.count??0;
      if (toCount>0 && itemVariantKey(afterTo)!==sourceKey) return false;
      if (toCount===beforeTo+count || sawFullDestIncrease) return true;
      if (isDrainingDest) return toCount<=beforeTo+count && sawFullDestIncrease;
      if (toCount>beforeTo+count || toCount<Math.max(0,beforeTo+count-1)) return false;
      if (to===0) return (scope.slot(2)?.count ?? 0)>beforeOutputCount;
      return sawFuelIgnition;
    };

    const maxStack=resolveMaxStackSize(target??source,this.data);
    const steps=planMinimalMoveClicks(source.count,beforeTo,count,maxStack);
    let mutation;
    const click=(index,button,mode)=>this._dispatchRawWindowClick(scope,index,button,mode,()=>{
      mutation??=op.mutationRecord?.beginMutation?.({kind:'window_move',from,to});
    });
    let ok=false;
    try {
      evidenceArmed=true;
      for (let i=0;i<steps.length;i++) {
        if (i===0 && op.softYieldSignal?.aborted && (scope.cursor()??null)===null && (window.selectedItem??null)===null) {
          throw notSent(error(E.INTERRUPTED,'Inventory move yielded to owner.',{
            reason:'yielded_to_owner',
            dispatch:'notSent',
            wholeCallNotSent:true,
            effects:FX.CONFIRMED,
          }));
        }
        const step=steps[i];
        const slotIdx=step.target==='source' ? from : to;
        await click(slotIdx,step.button,step.mode);
        if (i===0 && steps.length>1 && step.target==='source' && (window.selectedItem??null)===null && (scope.cursor()??null)===null) {
          const click1Budget=Math.min(150,this.inventoryWaitMs(op,150));
          await this.waitForCondition(op,()=>!valid() || (window.selectedItem??null)!==null || (scope.cursor()??null)!==null,click1Budget,
            [[this,'inventoryReceipt'],[op.bot,'windowOpen'],[op.bot,'windowClose']]);
        }
        if (!valid()) throw uncertain(null,'Inventory window invalidated mid-transfer.');
      }

      const totalBudget=this.inventoryWaitMs(op,600);
      const verifyBudget=Math.min(250,Math.floor(totalBudget*0.65));
      ok=valid() && moveVerified();
      if (!ok && valid() && verifyBudget>0) {
        const waitEvents=[[this,'inventoryReceipt'],...(isProcessingDest?[[this,'windowProperty']]:[]),[op.bot,'windowOpen'],[op.bot,'windowClose']];
        const verifyAbort=new AbortController();
        const verifySignal=AbortSignal.any([op.signal,verifyAbort.signal]);
        const verifyOp={
          ...op,
          signal:verifySignal,
          wait:p=>abortable(this.track(p),verifySignal),
          guard:()=>{ op.guard(); check(verifySignal); },
        };
        const syncPromise=bot._syncWindow
          ? this.syncEvidence(window,verifyOp,verifyBudget).catch(()=>{})
          : Promise.resolve();
        try {
          ok=await this.waitForCondition(op,()=>!valid() || moveVerified(),verifyBudget,waitEvents) && valid() && moveVerified();
        } finally {
          verifyAbort.abort();
          await syncPromise;
        }
      }
    } finally {
      if (trackDestWitness) {
        this.off('inventoryReceipt',onEvidenceSlot);
        if (isProcessingDest) this.off('windowProperty',onEvidenceProp);
      }
    }
    if (ok) {
      if (mutation) op.mutationRecord?.confirmMutation?.(mutation);
      return;
    }

    let cursorCleanAtEnd=valid() && (scope.cursor()??null)===null && (window.selectedItem??null)===null;
    const cursorKnownEmpty=cursorCleanAtEnd;
    let cursorRecovered=false;
    if (!cursorCleanAtEnd && valid()) {
      const heldCursor=scope.cursor()??window.selectedItem;
      const canStackSlot=idx=>{
        if (idx<0 || idx>=totalSlots) return false;
        const cur=scope.slot(idx)??window.slots?.[idx]??null;
        if (!cur) return true;
        return heldCursor && itemVariantKey(cur)===itemVariantKey(heldCursor) &&
          cur.count+(heldCursor.count??1)<=resolveMaxStackSize(cur,this.data);
      };
      let recSlot=canStackSlot(from) ? from : null;
      if (recSlot==null) {
        const invStart=scope.player ? STORAGE_SLOTS_START : (window.inventoryStart ?? 0);
        for (let i=invStart;i<totalSlots;i++) {
          if (!(scope.slot(i)??window.slots?.[i]??null)) { recSlot=i; break; }
        }
        if (recSlot==null) {
          for (let i=0;i<invStart;i++) {
            if (!(scope.slot(i)??window.slots?.[i]??null)) { recSlot=i; break; }
          }
        }
      }
      if (recSlot!=null) {
        try {
          await click(recSlot,0,0);
          const recBudget=this.inventoryWaitMs(op,250);
          const cursorClean=()=>valid() && (scope.cursor()??null)===null && (window.selectedItem??null)===null;
          if (!cursorClean() && recBudget>0) {
            const recAbort=new AbortController();
            const recSignal=AbortSignal.any([op.signal,recAbort.signal]);
            const recOp={
              ...op,
              signal:recSignal,
              wait:p=>abortable(this.track(p),recSignal),
              guard:()=>{ op.guard(); check(recSignal); },
            };
            const recSync=bot._syncWindow
              ? this.syncEvidence(window,recOp,recBudget).catch(()=>{})
              : Promise.resolve();
            try {
              await this.waitForCondition(op,()=>!valid() || cursorClean(),recBudget,
                [[this,'inventoryReceipt'],[op.bot,'windowOpen'],[op.bot,'windowClose']]);
            } finally {
              recAbort.abort();
              await recSync;
            }
          }
          cursorRecovered=cursorClean();
        } catch (recErr) {
          op.guard();
        }
      }
    }
    const reason=cursorKnownEmpty
      ? 'window_move_unconfirmed'
      : cursorRecovered
        ? 'window_move_failed'
        : 'cursor_unknown';
    if (cursorRecovered && mutation) {
      if (sameStack(scope.slot(from),source) && sameStack(scope.slot(to),target))
        op.mutationRecord?.rejectMutation?.(mutation,'window_move_failed');
      else op.mutationRecord?.confirmMutation?.(mutation);
    }
    const err=uncertain(null,'Inventory move was not conserved.');
    err.details={ ...(err.details??{}), reason, cursorRecovered, cursorKnownEmpty };
    throw err;
  }
  dimension() { return this.bot.game.dimension; }
  pos() { return xyz(this.bot.entity.position); }
  snapshot() {
    const bot=this.bot, e=bot.entity, s=this.session;
    const related=s.relatedEntityIds, now=Date.now();
    for (const [id,until] of related) if (until<=now) related.delete(id);
    const nearby=Object.values(bot.entities)
      .filter(other=>other!==e && other?.position && other.isValid!==false &&
        !(other.name==='item' && s.excludedDropIds.has(other.id)))
      .map(other=>({other,distance:e.position.distanceTo(other.position),
        rank:scoreThreat(other,this.data.entitiesByName,related.has(other.id))}))
      .filter(v=>v.distance<=16).sort((a,b)=>b.rank-a.rank || a.distance-b.distance || a.other.id-b.other.id)
      .slice(0,16).map(({other,distance})=>{
        const dropStack=other.name==='item' ? safeDroppedItem(bot,other) : null;
        return {
          id:other.id,name:other.username??other.name,type:other.type??null,
          distance:Number(distance.toFixed(1)),pos:xyz(other.position),
          ...(related.has(other.id)&&{related:true}),
          ...(dropStack?.name && { item:dropStack.name,count:dropStack.count ?? 1 }),
        };
      });
    const slotName=dest=>this.ledger.item(dest==='hand' ? handSlot(bot) : equipmentSlots[dest])?.name ?? null;
    const rawTod=bot.time?.timeOfDay;
    const dayPhase=dayPhaseFromTime(rawTod);
    const weather=(bot.thunderState>0) ? 'thunder' : (bot.isRaining || bot.rainState>0) ? 'rain' : 'clear';
    const feetBlock=this.rawBlock(e.position);
    const motion=new Locomotion({t:this.terrain(),bot,source:this});
    const inWater=Boolean(e.isInWater || motion.waterCell());
    const lease=(this.navigationPort?.fallWaterAuthority?.arbiter ?? this._hostArbiter)?.lease;
    const biome=feetBlock?.biome?.name ?? (feetBlock?.biome?.id!=null ? this.data.biomes?.[feetBlock.biome.id]?.name ?? null : null);
    const light=(Number.isFinite(feetBlock?.light) || Number.isFinite(feetBlock?.skyLight))
      ? Math.max(Number.isFinite(feetBlock?.light) ? feetBlock.light : 0, Number.isFinite(feetBlock?.skyLight) ? feetBlock.skyLight : 0)
      : null;
    const effectsList=Object.values(e.effects ?? {}).map(({ id,amplifier,duration })=>({ id,amplifier,duration }));
    const containerRev=this.ledger.seq ?? 0;
    const hotbar=Array.from({ length:9 },(_,i)=>{
      const slot=36+i, it=this.ledger.item(slot);
      return {
        slot, index:i, name:it?.name ?? null, count:it?.count ?? 0,
        ...(it ? { itemRef:makeItemRef(it,{ epoch:this.epoch,containerRev,windowId:0,slot,registryData:this.data }) } : {}),
      };
    });
    return {
      epoch:this.epoch,containerRev,dimension:bot.game.dimension,ultrawarm:s.ultrawarm??null,bedWorks:this.bedWorks(),isSleeping:Boolean(bot.isSleeping),
      ...(s.levelId && { levelId:s.levelId }),pos:xyz(e.position),yaw:e.yaw,pitch:e.pitch,
      ...journeyHints(s.lastDeathHint,this.profile.home),
      onGround:e.onGround===true,inVehicle:Boolean(bot.vehicle),...(bot.vehicle && { vehicle:{ id:bot.vehicle.id,name:bot.vehicle.name ?? 'vehicle' } }),
      oxygen:this.ownOxygenLevel(),airSupply:this.ownAirSupply(bot),isInWater:Boolean(e.isInWater),isInLava:Boolean(e.isInLava),
      inWater,breathState:motion.breathState(inWater),activeReflex:snapshotActiveReflex(lease,this.epoch),
      health:bot.health,food:bot.food,
      equipment:{
        hand:slotName('hand'),
        offhand:slotName('off-hand'),
        head:slotName('head'),
        torso:slotName('torso'),
        legs:slotName('legs'),
        feet:slotName('feet'),
      },
      hotbar,
      loadedChunkRadius:computeLoadedChunkRadius(bot,e.position,s),
      time:{ timeOfDay:bot.time?.timeOfDay ?? null,isDay:bot.time?.isDay ?? null },
      env:{ dayPhase,weather,biome,light },
      inventory:this.ledger.totals(),emptySlots:bot.inventory.emptySlotCount(),
      effects:effectsList,potionEffects:effectsList,nearby,
    };
  }
  express(kind,{ entityId=null,targetPos=null }={}) {
    const s=this.session, bot=s?.bot;
    if (!this._canRunCosmeticGaze(s,bot,{ allowExpressLease:true })) return false;
    const ent=entityId!=null ? bot.entities?.[entityId] : null;
    const pt=ent?.position
      ? vec(ent.position).offset(0,ent.eyeHeight ?? (ent.height ?? 1)*0.85,0)
      : (targetPos ? vec(targetPos) : null);
    const applyGaze=(yaw,pitch)=>this._startSmoothGaze(s,bot,{ targetId:ent?.position ? entityId : null,yaw,pitch,stepImmediately:true,allowExpressLease:true });
    if (kind==='wave') {
      if (pt) {
        const [yaw,pitch]=lookAngles(bot.entity,pt);
        applyGaze(yaw,pitch);
      }
      return Boolean(sendArmSwing(bot,0));
    }
    if (kind==='turn') {
      const [yaw,pitch]=pt
        ? lookAngles(bot.entity,pt)
        : [(bot.entity.yaw ?? 0)+0.5,bot.entity.pitch ?? 0];
      return applyGaze(yaw,pitch);
    }
    if (kind==='nod') {
      const curYaw=bot.entity.yaw ?? 0, curPitch=bot.entity.pitch ?? 0;
      const nodPitch=Math.max(-Math.PI/2,Math.min(Math.PI/2,curPitch+0.25));
      return applyGaze(curYaw,nodPitch);
    }
    return false;
  }
  chat(line) { this.bot.chat(line); }
  rawBlock(pos) { return this.bot.blockAt(vec(pos).floored(),false); }
  _rawTerrain() { return this.rawView ??= new TerrainView(this,this.data,{ isCellUncertain:false,isNavBlocked:false,isWriteFenced:false }); }
  _placementTerrain() {
    return this.placementView ??= new TerrainView(this,this.data,{
      isNavBlocked:k=>this.isNavBlockedCell(k,{ includePrepared:false }),
      isWriteFenced:k=>this.isWriteFencedCell(k,{ includePrepared:false }),
      isCellUncertain:k=>this.isNavBlockedCell(k,{ includePrepared:false }),
    });
  }
  _navigationTerrain({ ignorePreparedPacket=null }={}) {
    if (ignorePreparedPacket==null) {
      return this.view ??= new TerrainView(this,this.data,{
        isNavBlocked:k=>this.isNavBlockedCell(k),
        isWriteFenced:k=>this.isWriteFencedCell(k),
        isCellUncertain:k=>this.isNavBlockedCell(k),
      });
    }
    return new TerrainView(this,this.data,{
      isNavBlocked:k=>this.isNavBlockedCell(k,{ ignorePreparedPacket }),
      isWriteFenced:k=>this.isWriteFencedCell(k,{ ignorePreparedPacket }),
      isCellUncertain:k=>this.isNavBlockedCell(k,{ ignorePreparedPacket }),
    });
  }
  terrain() {
    return this._navigationTerrain();
  }
  scanAround(opts={}) {
    return scanAround(this,{
      ...opts,
      isCellUncertain:opts?.isCellUncertain ?? (k=>this.isNavBlockedCell(k)),
    });
  }
  bedWorks() {
    const s=this.session;
    if (!s) return true;
    if (s.dimensionMeta && typeof s.dimensionMeta.bedWorks==='boolean') return s.dimensionMeta.bedWorks;
    if (s.ultrawarm===true) return false;
    const dim=s.bot?.game?.dimension ?? s.dimensionType ?? null;
    if (dim==='the_nether' || dim==='the_end') return false;
    return true;
  }
  isUltrawarm() {
    const s=this.session;
    if (!s) return null;
    const raw=s.ultrawarm;
    if (typeof raw==='boolean') return raw;
    if (raw && typeof raw==='object' && typeof raw.ultrawarm==='boolean') return raw.ultrawarm;
    if (typeof s.dimensionMeta?.ultrawarm==='boolean') return s.dimensionMeta.ultrawarm;
    const rawDim=s.bot?.game?.dimension ?? s.dimensionType ?? s.dimension ?? null;
    if (typeof rawDim==='string') {
      const dim=rawDim.replace(/^minecraft:/,'');
      if (dim==='the_nether') return true;
      if (dim==='overworld' || dim==='the_end') return false;
    }
    return null;
  }
  knownContainers(radius=32,origin=null) {
    const s=this.session, bot=s?.bot;
    if (!bot?.entity?.position || !this.containerMemory) return [];
    const base=origin ?? xyz(bot.entity.position);
    const dim=bot.game?.dimension ?? s.dimension ?? 'overworld';
    return this.containerMemory.query(radius,base,{ epoch:this.epoch,dimension:dim,includeStale:true })
      .map(rec=>({
        pos:rec.canonicalPos,
        ...(rec.partnerPos && { partnerPos:rec.partnerPos }),
        containerType:rec.containerType,
        title:rec.title,
        stale:rec.stale,
        updatedAt:rec.updatedAt,
        items:rec.slots.map((slotItem,slotIndex)=>slotItem ? { slot:slotIndex,name:slotItem.name,count:slotItem.count??1 } : null).filter(Boolean),
      }));
  }
  workPose() { return WorldGeometry.pose(this.bot.entity); }
  geometry(terrain=this.terrain()) { return new WorldGeometry(terrain); }
  bindNavigation(port) {
    this.navigationPort=port;
    if (port?.autonomyAuthority?.stack) {
      this.setAutonomyStack(
        port.autonomyAuthority.stack,
        port.autonomyAuthority.stopLatch,
        {
          arbiter:port.autonomyAuthority.arbiter,
          isForegroundActive:port.autonomyAuthority.isForegroundActive,
        },
      );
    }
    if (port?.verifier) {
      this.verifier=port.verifier;
      if (this.actionTxn) this.actionTxn.placementVerifier=port.verifier;
    }
  }
  _navigationTimingCtx(ctx={}) {
    const stopGeneration=ctx.stopGeneration ?? this.stopGeneration;
    const nowPerf=performance.now();
    const wallRem=ctx.deadline!=null ? Math.max(0,ctx.deadline-Date.now()) : Infinity;
    const timeoutRem=ctx.timeoutMs!=null ? Math.max(0,ctx.timeoutMs) : Infinity;
    const baseDeadlineMs=ctx.deadlineMs!=null ? ctx.deadlineMs : Infinity;
    const deadlineMs=Math.min(baseDeadlineMs,nowPerf+Math.min(wallRem,timeoutRem));
    return {
      stopGeneration,
      ...(Number.isFinite(deadlineMs) && { deadlineMs }),
      ...(ctx.timeoutMs!==undefined && { timeoutMs:ctx.timeoutMs }),
      ...(ctx.onSearch && { onSearch:ctx.onSearch }),
      ...(ctx.onPlanningSlice && { onPlanningSlice:ctx.onPlanningSlice }),
      ...(ctx.recordPhase && { recordPhase:ctx.recordPhase }),
      ...(ctx.markFirstInput && { markFirstInput:ctx.markFirstInput }),
    };
  }
  navigate(goal,spec,ctx={}) {
    return this.operation(ctx,op=>{
      const leash=ctx.leash??(op.isReflex && goal.kind==='retreat' ? this.activeLeash(op.bot) : null);
      return this.runNavigation(leash?Goals.withLeash(goal,leash):goal,spec,{...op,...this._navigationTimingCtx(ctx)});
    });
  }
  navigateShortStep(goal,spec,ctx={}) {
    return this.operation(ctx,op=>new NavigationEngine(this._navigationHost(op)).shortStep(
      goal,spec,{...op,...this._navigationTimingCtx(ctx)}));
  }
  harvestToolPolicy(raw,bot=this.bot) {
    if (!raw) return { requireHarvestTool:false,harvestToolNames:null };
    const name=raw.name ? normalize(raw.name) : null;
    const botDef=name ? (bot.registry?.blocksByName?.[raw.name] ?? bot.registry?.blocksByName?.[name]) : null;
    const mcDef=name ? this.data.blocksByName[name] : null;
    const desc=this.terrain().describe(raw);
    if (desc.isFoliageObstacle || desc.isSoftCover) {
      return { requireHarvestTool:false,harvestToolNames:null };
    }
    const harvestTools=botDef?.harvestTools ?? mcDef?.harvestTools;
    const bareCanHarvest=typeof raw.canHarvest==='function' ? Boolean(raw.canHarvest(null)) : !harvestTools;
    const requireHarvestTool=Boolean(harvestTools) || !bareCanHarvest;
    let harvestToolNames=null;
    if (requireHarvestTool && !botDef?.harvestTools && mcDef?.harvestTools) {
      harvestToolNames=new Set();
      for (const tid of Object.keys(mcDef.harvestTools)) {
        const itemName=this.data.items[Number(tid)]?.name;
        if (itemName) harvestToolNames.add(itemName);
      }
    }
    return { requireHarvestTool,harvestToolNames };
  }
  worldSnapshot(scope={}) {
    return this.worldQuery.snapshot({
      epoch:this.epoch,
      dimension:this.session?.bot?.game?.dimension ?? this.session?.dimension ?? 'overworld',
      ...(scope && typeof scope==='object' ? scope : {}),
    });
  }
  toolSnapshot(scope={}) {
    const bot=this.bot;
    const items=[];
    for (let slot=9; slot<=45; slot++) {
      const ledgerItem=this.ledger.item(slot);
      if (!ledgerItem) continue;
      const botItem=bot.inventory?.slots?.[slot];
      const def=bot.registry?.itemsByName?.[ledgerItem.name] ?? this.data.itemsByName[ledgerItem.name];
      items.push({
        slot,
        name:ledgerItem.name,
        count:ledgerItem.count,
        type:botItem?.name===ledgerItem.name ? (botItem.type ?? def?.id ?? null) : (def?.id ?? null),
        durabilityUsed:botItem?.name===ledgerItem.name ? botItem.durabilityUsed : undefined,
        maxDurability:botItem?.name===ledgerItem.name ? botItem.maxDurability : def?.maxDurability,
        nbt:botItem?.name===ledgerItem.name ? botItem.nbt : undefined,
        enchants:botItem?.name===ledgerItem.name ? botItem.enchants : undefined,
      });
    }
    return buildToolSnapshot({
      scope,
      epoch:this.epoch,
      dimension:bot.game?.dimension ?? this.session?.dimension ?? 'overworld',
      inventorySeq:this.ledger.seq,
      heldSlot:handSlot(bot),
      items,
      totals:this.ledger.totals(),
      foodsByName:this.data.foodsByName ?? {},
      mcData:this.data,
      foodLevel:bot.food ?? 20,
      foodSaturation:bot.foodSaturation ?? null,
      entityEffects:bot.entity?.effects ?? null,
    });
  }
  threatSample() {
    const s=this.session;
    if (!s?.bot) return null;
    if (s.lastThreatSample && Boolean(s.lastThreatSample.shield?.raised)===Boolean(s.shieldRaised)) {
      return s.lastThreatSample;
    }
    return this.computeThreatSample(s,s.bot,Date.now());
  }
  _resolveExcludedDropPositions() {
    const s=this.session;
    const ids=s?.excludedDropIds;
    if (!ids?.size) return [];
    const entities=s.bot?.entities;
    const tracked=s.trackedDrops;
    const out=[];
    for (const id of ids) {
      const live=entities?.[id];
      const rawPos=(live && live.isValid!==false && live.position) ? live.position : tracked?.get(id)?.pos;
      if (!rawPos || !Number.isFinite(rawPos.x) || !Number.isFinite(rawPos.y) || !Number.isFinite(rawPos.z)) continue;
      const p={ x:Number(rawPos.x),y:Number(rawPos.y),z:Number(rawPos.z) };
      out.push({ id,x:p.x,y:p.y,z:p.z,pos:p });
    }
    return out;
  }
  _navigationHost(op,{readOnly=false}={}) {
    const {bot}=op, port=this.navigationPort??this;
    if (!readOnly) this._wrapBotGenericPlace(bot);
    const denyWrite=()=>{ throw error(E.POLICY_DENIED,'Read-only navigation probe cannot perform physical writes.'); };
    return {bot,body:this,terrain:this._navigationTerrain(),
      terrainForPrepared:packet=>this._navigationTerrain({ ignorePreparedPacket:packet }),
      verifier:this.verifier,actionTxn:this.actionTxn,
      memory:this.session.navigationMemory,worldProfile:this.navigationPort?.profile??this.profile.name,
      blockPolicy:port.blockPolicy,dimension:()=>bot.game.dimension,rawBlock:p=>this.rawBlock(p),
      isCellUncertain:k=>this.isNavBlockedCell(k),
      isNavBlocked:k=>this.isNavBlockedCell(k),
      isWriteFenced:k=>this.isWriteFencedCell(k),
      excludedDrops:()=>this._resolveExcludedDropPositions(),
      now:()=>performance.now(),
      miningCost:(pos,medium)=>{
        const raw=this.rawBlock(pos);
        const policy=this.harvestToolPolicy(raw,bot);
        return this.miningChoice(raw,op,{medium,...policy}).costMs;
      },
      refreshScaffolds:readOnly?null:async ctx=>{
        if (!this.ledger.inventoryStateStale || !bot._syncWindow) return false;
        await this.syncPlayerInventory(ctx,()=>!this.ledger.inventoryStateStale,this.inventoryWaitMs(ctx,800));
        ctx.guard();
        return true;
      },
      aim:readOnly?denyWrite:p=>op.wait(bot.lookAt(p,true)),
      cut:readOnly?denyWrite:(block,pos,authorize,ctx)=>{
        const policy=this.harvestToolPolicy(block,bot);
        return this.cutBlock(block,pos,{...op,...ctx},authorize,this.verifier,policy);
      },
      useDoor:readOnly?denyWrite:(pos,hit,ctx)=>{
        const sent=dispatchInput({...op,...ctx},()=>this.useInput(bot,pos,hit));
        if (sent!==false) op._mutated=true;
        return sent;
      },
    };
  }
  async runNavigation(goal,spec,op) {
    const host=this._navigationHost(op,{readOnly:false});
    const result=await (goal.escape && goal.vitalPlan ? this.runSelectedVitalExit(host,goal,spec,op)
      : new NavigationEngine(host).run(goal,spec,op));
    op.recordNavigationTiming?.(result.timing);
    return result;
  }
  async runSelectedVitalExit(host,goal,spec,op) {
    const {vitalPlan:plan,escape:hazard}=goal, {bot}=op, dimension=bot.game.dimension;
    const end=Math.min(op.deadlineMs??Infinity,performance.now()+(op.timeoutMs??4000));
    const startY=bot.entity.position.y;
    let ex;
    const guard=()=>{
      op.guard();
      if(this.epoch!==op.epoch || bot.game.dimension!==dimension ||
         op.stopGeneration!=null && this.stopGeneration!==op.stopGeneration)throw interrupted();
      const current=ex?.motion.hazard({checkAir:hazard!=='drowning'});
      if(current && current!==hazard)throw switchedHazard(hazard,current);
      if(performance.now()>=end)throw error(E.TIMEOUT,'Vital exit deadline expired.');
    };
    const edits={broken:0,placed:0,opened:0};
    ex=new Executor(host,routeSpec(spec),{...op,guard,dimension,goal,deadlineMs:end},edits);
    const startOx=ex.motion.oxygenLevel();
    const startAir=ex.motion.airSupply();
    const forced=()=>ex.correct();
    bot.on('forcedMove',forced);
    const result=(reached,reason=null)=>({reached,partial:!reached,basis:'observed_pose',pos:ex.pose(),edits,reason,
      exitKey:plan.exitKey,regionKey:plan.regionKey,stateSig:plan.stateSig,effects:reached?FX.CONFIRMED:FX.PARTIAL});
    const progress=breathable=>{
      const {reached,...state}=result(false,'ascent_progress');
      return {...state,status:'progress',vitalOutcome:'progress',ascentProgress:true,breathable};
    };
    let tread=null;
    const finish=()=>{
      const breathable=host.terrain.breathable(ex.motion.eye()), current=ex.motion.hazard({checkAir:false});
      if(current && current!==hazard)throw switchedHazard(hazard,current);
      const stableDry=hazard!=='drowning' || isStableWaterExit(host.terrain,bot.entity,ex.motion,{dryOnly:true});
      const stableWater=hazard==='drowning' && ['open_water_surface','shallow_seabed'].includes(plan.category) &&
        isStableWaterExit(host.terrain,bot.entity,ex.motion);
      if(!current && (stableDry || stableWater) && (hazard!=='drowning' || breathable)) {
        const air=ex.motion.airSupply();
        if (hazard==='drowning' && ex.motion.waterCell() &&
            !(ex.motion.oxygenLevel()>=18 || Number.isFinite(startAir) && air>startAir)) return progress(true);
        return {...result(true),vitalOutcome:'escaped'};
      }
      if(hazard==='drowning' && !stableDry) {
        const ox=ex.motion.oxygenLevel();
        if(ex.motion.waterCell() &&
           ((ex.pose().y>=startY+.5 && (!Number.isFinite(ox) || ox>=18 || performance.now()>=end-50)) ||
            (tread?.recovered===true && breathable && (!Number.isFinite(ox) || ox>=18)))) {
          // This refuge is a checkpoint, not an escape or a failed outlet.
          // Leave reached unset so the arbiter won't back off a rising player.
          return progress(breathable);
        }
        return result(false,'no_escape');
      }
      return result(false,'no_escape');
    };
    let treading=false;
    try {
      guard();
      const canTread=typeof bot.physics?.simulatePlayer==='function' && ex.motion.waterCell() &&
        !isStableWaterExit(host.terrain,bot.entity,ex.motion);
      if (hazard==='drowning' && host.terrain.breathable(ex.motion.eye()) && !canTread) {
        return {...result(false,'already_breathable'),status:'blocked',partial:false,effects:FX.CONFIRMED,
          dispatch:'notSent',wholeCallNotSent:true,vitalOutcome:'no_op',breathable:true};
      }
      for(const edge of plan.route ?? []) {
        const from=hazard==='drowning'?ex.stance():cell(ex.pose());
        if(!from || hazard==='drowning' && host.terrain.transitionBoxes(from,edge).some(box=>host.terrain.obstacles(box).length) ||
           !await ex.motion.travel(edge,from,{emergency:true}))return finish();
      }
      guard();
      const curOx=ex.motion.oxygenLevel();
      const dryExit=isStableWaterExit(host.terrain,bot.entity,ex.motion,{dryOnly:true});
      if(hazard==='drowning' && !dryExit &&
         (!Number.isFinite(curOx) || curOx<18 || startOx<18 || !isStableWaterExit(host.terrain,bot.entity,ex.motion)) &&
         ex.motion.waterCell() && typeof ex.motion.treadSurface==='function') {
        treading=true;
        tread=await ex.motion.treadSurface(end);
      }
      return finish();
    } catch(err) {
      if(hazard==='drowning' && err.code===E.TIMEOUT && (treading || ex.pose().y>=startY+.5))return finish();
      throw err;
    } finally {bot.off('forcedMove',forced);ex.clear();}
  }
  probeNavigation(goalSet,spec={},ctx={}) {
    const s=this.session, bot=this.bot;
    const epoch=ctx.epoch ?? this.epoch;
    const timing=this._navigationTimingCtx(ctx);
    const { stopGeneration }=timing;
    const signal=AbortSignal.any([this.controls.signal,...(ctx.signal ? [ctx.signal] : [])]);
    const guard=()=>{
      check(signal);
      ctx.guard?.();
      if (epoch!==this.epoch || this.session!==s || s.ended) throw error(E.EPOCH_STALE,'Body generation changed.');
      if (stopGeneration!==this.stopGeneration) throw interrupted();
    };
    const readOp={ bot,guard,signal,epoch,...timing };
    return new NavigationEngine(this._navigationHost(readOp,{readOnly:true})).probe(goalSet,spec,readOp);
  }
  blockAt(pos) { const b=this.rawBlock(pos); return b ? normalize(b.name) : null; }
  observedBlock(pos) {
    const k=key(pos), t=this.terrain().at(pos);
    if(!t.loaded || this.isNavBlockedCell(k))return null;
    // Client chunks are populated by inbound world data. Unconfirmed geometry
    // stays excluded until a matching inbound update clears the geometry fence.
    return {epoch:this.epoch,pos,state:t.isAir?'air':t.name,stateId:t.stateId,properties:t.properties};
  }
  isPassable(pos) {
    const b=this.rawBlock(pos);
    return !!b && !b.solid && b.boundingBox==='empty' && !['water','lava','fire','soul_fire'].includes(normalize(b.name));
  }
  blocksSight(pos) { const b=this.rawBlock(pos); return !b || b.boundingBox==='block'; }
  isFullBlock(name) {
    const collision=this.data.blockCollisionShapes, id=collision.blocks[name];
    const full=i=>{
      const shapes=collision.shapes[i];
      return shapes?.length===1 && shapes[0].every((v,k)=>v===(k<3?0:1));
    };
    return Array.isArray(id) ? id.every(full) : !!full(id);
  }
  nearbyEntities(radius, origin = null, username) {
    const bot=this.bot, defs=this.data.entitiesByName, base=origin ?? bot.entity.position;
    return Object.values(bot.entities).filter(e=>e!==bot.entity && e.position && e.isValid!==false &&
      (username===undefined || e.username===username || e.name===username) && distance(e.position,base)<=radius).map(e=>{
      const dist=Number(distance(e.position,base).toFixed(2));
      const category=isPlayerEntity(e) ? 'player' : isHostileEntity(e,defs) ? 'hostile' : 'passive';
      const health=Number.isFinite(e.health) ? e.health : (Number.isFinite(e.metadata?.[9]) ? e.metadata[9] : null);
      return {id:e.id,uuid:e.uuid,name:e.name,username:e.username,type:e.type,category,distance:dist,
        ...(health!==null && {health}),pos:xyz(e.position),width:e.width,height:e.height};
    }).sort((a,b)=>(a.distance-b.distance) || (a.id-b.id));
  }
  trackPlayer(player) {
    const s=this.session, bot=this.bot, epoch=this.epoch, dim=bot.game.dimension;
    const e=Object.values(bot.entities).find(e=>e!==bot.entity && e.isValid!==false &&
      isPlayerEntity(e) && (e.username??e.name)===player);
    const uuid=e?.uuid;
    // Entity IDs can be reused, including by the same account after respawn.
    return ()=>e && s===this.session && !s.ended && this.epoch===epoch && bot.game.dimension===dim && (!e.dimension || e.dimension===dim) &&
      bot.entities[e.id]===e && e.uuid===uuid && (e.username??e.name)===player && e.isValid!==false && e.position &&
      distance(e.position,bot.entity.position)<=64 && this.rawBlock(e.position) ?
      {id:e.id,uuid:e.uuid,pos:xyz(e.position),width:e.width,height:e.height,eyeHeight:e.eyeHeight} : null;
  }
  lookAt(point,ctx) {
    return this.operation(ctx,async op=>{
      const {bot,wait,signal,guard,isReflex}=op;
      guard();
      if (signal.aborted) throw abortReason(signal);
      const reflex=ctx?.isReflex ?? isReflex;
      const instant=ctx?.instant !== undefined ? ctx.instant !== false : !reflex;
      const s=this.session, initial=bot.entity, {yaw,pitch}=initial;
      if(reflex)s.idleGaze=true;
      // Finish Mineflayer's smooth look task if the owner revokes the lease.
      const cancel=()=>{ try { Promise.resolve(bot.look?.(bot.entity===initial?yaw:bot.entity.yaw,bot.entity===initial?pitch:bot.entity.pitch,true)).catch(()=>{}); } catch {} };
      try {
        guard();
        if (signal.aborted) throw abortReason(signal);
        const smoothReflex=reflex && !instant;
        let onAbort=cancel;
        let aborted;
        if (smoothReflex) {
          aborted=new Promise((_,reject)=>{
            onAbort=()=>{ try{cancel();}finally{reject(abortReason(signal));} };
          });
          aborted.catch(()=>{});
        }
        signal.addEventListener('abort',onAbort,{once:true});
        try {
          const p=Promise.resolve(dispatchInput(op,()=>bot.lookAt(vec(point),instant)));
          p.catch(()=>{});
          if (smoothReflex) {
            if (signal.aborted) onAbort();
            await Promise.race([p,aborted]);
          } else {
            await wait(p);
          }
        } finally {
          signal.removeEventListener('abort',onAbort);
        }
        if (!smoothReflex) {
          guard();
          if (instant && bot.entity) {
            const [tyaw,tpitch]=lookAngles(bot.entity,point);
            this.sendLookPacket?.(tyaw,tpitch,{ ...op,markFirstInput:undefined });
          }
        }
        guard();
        return viewCosine(bot.entity,point)>=Math.cos(Math.PI/90);
      }
      finally {if(reflex)s.idleGaze=false;}
    });
  }
  droppedItems(radius, origin = null) {
    const bot=this.bot, base=origin ?? bot.entity.position;
    return Object.values(bot.entities).filter(e=>e?.name==='item' && !this.session.excludedDropIds.has(e.id) && e.isValid!==false && e.position &&
      distance(e.position,base)<=radius)
      .map(e=>{
        const stack=safeDroppedItem(bot,e);
        return stack && {id:e.id,item:stack.name,count:stack.count??1,nbt:stack.nbt??null,
          distance:Number(distance(e.position,base).toFixed(2)),
          spawnSeq:this.session.trackedDrops.get(e.id)?.spawnSeq,pos:xyz(e.position)};
      }).filter(d=>d?.item)
      .sort((a,b)=>(a.distance-b.distance) || (a.id-b.id));
  }
  observeBlocks(opts={},ctx=null) {
    return this.worldQuery.observeBlocks(opts,ctx);
  }
  observeBox(opts={},ctx=null) {
    return this.worldQuery.observeBox(opts,ctx);
  }
  findBlocks(opts={}) {
    const matches=this.worldQuery.findBlocksSync(opts), s=this.session;
    s?.tactical?.rememberTargets(matches,s.bot?.entity?.position);
    return matches;
  }
  async findBlocksAsync(opts={},ctx=null) {
    const s=this.session, tactical=s?.tactical, dimension=s?.bot?.game?.dimension;
    const matches=await this.worldQuery.findBlocks(opts,ctx);
    if (tactical===this.session?.tactical && dimension===s?.bot?.game?.dimension)
      tactical?.rememberTargets(matches,s?.bot?.entity?.position);
    return matches;
  }

  track(promise) {
    const task=Promise.resolve(promise);
    this.pending.add(task);
    task.then(()=>this.pending.delete(task),()=>this.pending.delete(task));
    return task;
  }
  operation(ctx,fn,cap=null,target=null) {
    ctx.guard();
    const s=this.session, bot=this.bot;
    if(s.fallWater?.lease)throw error(E.BODY_BUSY,'Fall-water owns the body.');
    const epoch=this.epoch;
    const signal=AbortSignal.any([this.controls.signal,...(ctx.signal?[ctx.signal]:[])]);
    const guard=()=>{
      check(signal); ctx.guard();
      if (epoch!==this.epoch || this.session!==s || s.ended) throw error(E.EPOCH_STALE,'Body generation changed.');
    };
    guard();
    const isReflex=Boolean(ctx?.isReflex || ctx?.jobId==='reflex');
    const reflexHazard=ctx?.reflexHazard ?? null;
    const reflexExitKey=ctx?.reflexExitKey ?? null;
    const reflexIntent=ctx?.reflexIntent ?? null;
    const prevWrite=s.activeWrite;
    const tier=ctx.tier??prevWrite?.tier??(isReflex?(reflexHazard?T.VITAL_ESCAPE:T.IDLE_AUTONOMY):T.COGNITIVE_TASK);
    const writeLease={epoch,signal,tier,generation:++s.writeGeneration};
    s.activeWrite=writeLease;
    this._cancelSmoothGaze(s);
    const wait=promise=>abortable(this.track(promise),signal);
    const timing=this._navigationTimingCtx(ctx);
    const op={
      ...timing,bot,guard,signal,softYieldSignal:ctx.softYieldSignal ?? null,wait,epoch,isReflex,reflexHazard,
      mutationRecord:ctx.mutationRecord,
      _dispatched:false,
      _mutated:false,
      _trackMutationOnly:false,
      _onDispatched:()=>{ op._dispatched=true; },
      markDispatched:()=>{ op._dispatched=true; },
      markMutated:()=>{ op._mutated=true; },
      ...(reflexExitKey!=null && { reflexExitKey }),
      ...(reflexIntent!=null && { reflexIntent }),
    };
    const tactical=s.tactical, dimension=bot.game?.dimension;
    const record=(reason,pos)=>{
      if (cap && this.session===s && this.epoch===epoch && !s.ended && s.tactical===tactical && bot.game?.dimension===dimension)
        tactical.record(cap,reason,pos??bot.entity?.position,Date.now());
    };
    const task=Promise.resolve().then(()=>fn(op));
    const observed=cap ? task.then(result=>{
      if (result?.reason && ['blocked','partial','unconfirmed'].includes(result.status))
        record(result.reason,target??result.diagnosis?.blocker??result.pos);
      return result;
    }) : task;
    const work=observed.catch(err=>{
        if (!signal.aborted) record(err.details?.reason??err.code,target);
        if (signal.aborted) throw preserveOrAnnotateAbort(signal,op,err);
        throw err;
      })
      .finally(()=>{ if (s.activeWrite===writeLease) s.activeWrite=prevWrite; });
    return this.track(work);
  }
  v5Move(args={},ctx={}) {
    return this.operation(ctx,async op=>{
      const { bot,guard }=op;
      op._trackMutationOnly=true;
      const started=performance.now(), firstInput=op.markFirstInput;
      let searchMs=0,firstInputMs=null;
      op.markFirstInput=()=>{
        firstInputMs??=performance.now()-started;
        firstInput?.();
      };
      op.recordNavigationTiming=t=>{searchMs+=t?.searchMs??0;};
      const timing=()=>{
        const totalMs=performance.now()-started;
        return {searchMs,execMs:Math.max(0,totalMs-searchMs),totalMs,firstInputMs};
      };
      const s=this.session;
      const startPos=xyz(bot.entity.position);
      const keepShieldInCombat=Boolean(
        s.combat && (s.shieldRaised || this._activeHold?.itemName==='shield') &&
        (this.ledger.item(OFFHAND_SLOT)?.name==='shield' || bot.inventory?.slots?.[OFFHAND_SLOT]?.name==='shield')
      );
      if (!keepShieldInCombat && (s.shieldRaised || this._activeHold?.itemName==='shield')) {
        this._releaseActiveHold(s,bot);
      }
      if (op.isReflex && args.entityId!=null && s.excludedDropIds?.has(args.entityId)) {
        return { status:'blocked',reached:false,pos:startPos,distance:null,edits:{ broken:0,placed:0 },effects:FX.CONFIRMED,dispatch:'notSent',wholeCallNotSent:true,reason:'excluded_drop',timing:timing() };
      }
      const hazard=op.isReflex && op.reflexHazard;
      const routeMode=hazard ? 'safe' : (args.route ?? 'wilderness');
      const spec=routeMode==='safe'
        ? {
            mode:'safe',maxBreak:hazard ? 0 : args.maxBreak ?? 2,maxPlace:hazard ? 0 : args.maxPlace ?? 1,
            ...(hazard && { allowOpenDoors:false }),
            ...(!hazard && args.allowParkour!==undefined && { allowParkour:args.allowParkour }),
            ...(!hazard && args.allowLongParkour!==undefined && { allowLongParkour:args.allowLongParkour }),
          }
        : {
            ...routeSpec('wilderness'),
            maxBreak:args.maxBreak ?? 6,
            maxPlace:args.maxPlace ?? 4,
            ...(args.allowParkour!==undefined && { allowParkour:args.allowParkour }),
            ...(args.allowLongParkour!==undefined && { allowLongParkour:args.allowLongParkour }),
            ...(args.allowBridge!==undefined && { allowBridge:args.allowBridge }),
            ...(args.allowPillar!==undefined && { allowPillar:args.allowPillar }),
          };

      let goal;
      if (hazard) {
        goal=Goals.escape(hazard);
        const motion=new Locomotion({t:this.terrain(),bot,source:this});
        const sample=!s.ended && s.gate?.done && bot.health>0 ? this._sampleReflexMotion(motion) : null;
        if (sample?.hazard===hazard) {
          const intent=this.reflexContext('mc.move',args,{ ...op,reflexHazard:hazard });
          if (intent?.exitKey || hazard==='drowning') {
            const plans=this.vitalExits(motion,hazard,sample.breath);
            const vitalPlan=intent?.exitKey ? plans.find(x=>x.exitKey===intent.exitKey) : (plans.find(x=>!x.requiresDig) ?? plans[0]);
            if (!vitalPlan && intent?.exitKey) {
              throw new ContractError(E.NO_PATH,'The selected vital exit is no longer traversable.',{ details:{ reason:'exit_changed',hazard } });
            }
            if (vitalPlan) goal={ ...goal,vitalPlan };
          }
        }
      } else if (args.work) {
        goal=Goals.work(args.work,routeMode);
      } else if (args.surface) {
        goal=Goals.surface(args.surface);
      } else if (args.level) {
        goal=Goals.level(args.level);
      } else if (args.overland) {
        goal=Goals.overland(args.overland);
      } else if (args.to) {
        goal=Goals.within(args.to,args.range ?? 1.5);
      } else if (args.near) {
        goal=Goals.approach(args.near,args.range ?? 3,this.terrain());
      } else if (args.entityId!=null) {
        const eid=args.entityId, entity=bot.entities?.[eid];
        if (!entity || entity.isValid===false || !entity.position) {
          return { status:'blocked',reached:false,pos:startPos,distance:null,edits:{ broken:0,placed:0 },effects:FX.CONFIRMED,dispatch:'notSent',wholeCallNotSent:true,reason:'target_missing',timing:timing() };
        }
        if (entity.name==='item') {
          const initialDrop=safeDroppedItem(bot,entity) ?? s.trackedDrops?.get(eid) ?? null;
          const initName=initialDrop?.name ?? initialDrop?.item ?? null;
          const intent=op.isReflex ? this.reflexContext('mc.move',args,op) : null;
          const idle=intent?.ruleId==='idle_pickup';
          const spawnKey=s.entitySpawnKeys.get(eid)??s.trackedDrops.get(eid)?.spawnSeq??eid;
          if (idle && (spawnKey!==intent.dropSpawnKey || initName!==intent.item)) {
            return { status:'blocked',reached:false,collected:false,pos:startPos,effects:FX.CONFIRMED,
              dispatch:'notSent',wholeCallNotSent:true,reason:'target_changed',timing:timing() };
          }
          let otherSelfCollectQty=0;
          const trackCollect=pkt=>{
            if (pkt?.collectorEntityId===bot.entity?.id && pkt?.collectedEntityId!==eid) {
              otherSelfCollectQty+=Math.max(1,pkt.pickupItemCount ?? 1);
            }
          };
          bot._client?.on?.('collect',trackCollect);
          let pickupRes;
          try {
            const dropLeash=args.leash ?? ctx?.leash ?? null;
            pickupRes=await this.pickupController.pickup({
              entityId:eid,idle,
              timeoutMs:args.timeoutMs ?? 3000,
              routeSpec:{
                ...spec,
                ...(dropLeash ? { leash:dropLeash } : {}),
              },
            },op);
          } finally {
            bot._client?.off?.('collect',trackCollect);
          }
          const dropDispatch=pickupRes.dispatch;
          const edits=pickupRes.edits ?? { broken:0,placed:0 };
          if (pickupRes.effects!==FX.UNKNOWN && pickupRes.obtained>0 && !pickupRes.collected &&
              otherSelfCollectQty>0 && pickupRes.obtained<=otherSelfCollectQty) {
            return {
              status:'blocked',
              reached:false,
              collected:false,
              pos:pickupRes.pos ?? xyz(bot.entity.position),
              distance:null,
              edits,
              timing:timing(),
              effects:pickupRes.effects,
              dispatch:dropDispatch,
              ...(dropDispatch==='notSent' && { wholeCallNotSent:true }),
              reason:'drop_vanished',
              ...(initName ? { inventoryDelta:{ item:initName,delta:pickupRes.obtained } } : (pickupRes.inventoryDelta ? { inventoryDelta:pickupRes.inventoryDelta } : {})),
            };
          }
          return {
            status:pickupRes.status,
            reached:Boolean(pickupRes.reached || pickupRes.status==='ok'),
            collected:Boolean(pickupRes.collected),
            ...(pickupRes.collectedByOther ? { collectedByOther:true } : {}),
            ...(pickupRes.obtained>0 ? { obtained:pickupRes.obtained } : {}),
            pos:pickupRes.pos ?? xyz(bot.entity.position),
            distance:pickupRes.status==='ok' ? 0 : null,
            edits,
            timing:timing(),
            effects:pickupRes.effects ?? FX.CONFIRMED,
            dispatch:dropDispatch,
            ...(dropDispatch==='notSent' && pickupRes.status==='blocked' && { wholeCallNotSent:true }),
            ...(pickupRes.reason ? { reason:pickupRes.reason } : {}),
            ...(pickupRes.inventoryDelta ? { inventoryDelta:pickupRes.inventoryDelta } : {}),
          };
        } else {
          goal=Goals.entityBand(()=>{
            const live=bot.entities?.[eid];
            return live && live.isValid!==false ? live : null;
          },this.terrain(),{ min:0,max:Math.max(0.5,args.range ?? 1.5),visible:false,combat:Boolean(args.combat) });
        }
      } else if (args.awayFrom) {
        const away=args.awayFrom;
        const preferredId=ctx?.targetId ?? ctx?.reflexIntent?.targetId ?? args.targetId ?? null;
        let target=(preferredId!=null && bot.entities?.[preferredId]?.position && bot.entities[preferredId].isValid!==false)
          ? bot.entities[preferredId]
          : null;
        if (!target) {
          let bestDist=2.5;
          for (const e of Object.values(bot.entities ?? {})) {
            if (!e || e===bot.entity || !e.position || e.isValid===false) continue;
            const d=distance(e.position,away);
            if (d<=bestDist) { bestDist=d; target=e; }
          }
        }
        const intent=op.isReflex ? this.reflexContext('mc.move',args,op) : null;
        const rangedOrigins=op.isReflex ? ctx.rangedOrigins ?? ctx.reflexIntent?.rangedOrigins ?? intent?.rangedOrigins : null;
        const preferCover=op.isReflex && (ctx.preferCover || ctx.reflexIntent?.preferCover || intent?.preferCover || rangedOrigins?.length);
        const radius=args.distance ?? 8;
        const startDistance=distance(bot.entity.position,target?.position ?? away);
        // An exposed bot already outside the minimum still needs cover or progress away.
        const exposedRadius=rangedOrigins?.length && startDistance>=radius ? startDistance+1 : radius;
        const retreatOpts=preferCover ? { preferCover:true, rangedOrigins, exposedRadius, terrain:this.terrain() } : {};
        goal=Goals.retreatFrom(()=>target && bot.entities?.[target.id]===target && target.isValid!==false ? target.position : away,radius,retreatOpts);
      } else {
        throw wholeNotSent(error(E.BAD_ARGUMENT,'Move requires one of { to, near, entityId, awayFrom, work, surface, level, overland }.'));
      }

      const bypassWorkLeash=Boolean(ctx?.bypassWorkLeash || ctx?.reflexIntent?.bypassWorkLeash);
      let leash=args.leash ?? ctx?.leash ?? null;
      if (!leash && op.isReflex && (goal.kind==='retreat' || bypassWorkLeash)) {
        if (bypassWorkLeash) {
          const base=this.autonomy?.getAnchor?.(ANCHOR_KINDS.BASE);
          if (base && (base.dimension==null || base.dimension===bot.game.dimension) &&
              ((base.worldProfile ?? base.profile)==null || (base.worldProfile ?? base.profile)===this.profile.name)) {
            leash=base;
          }
        } else {
          leash=this.activeLeash(bot);
        }
      }
      const boundedGoal=leash && !goal.leash ? Goals.withLeash(goal,leash) : goal;
      const r=await this.runNavigation(boundedGoal,spec,{ ...op,timeoutMs:args.timeoutMs ?? (hazard ? 4000 : 30000) });
      const {mutationRecord}=op;
      const pos=r.pos ?? xyz(bot.entity.position), edits=r.edits ?? {broken:0,placed:0};
      const hadEdits=Boolean(edits.broken || edits.placed || edits.opened || mutationRecord?.hasConfirmedMutation?.());
      const uncertain=Boolean(r.pendingWrite || r.effects===FX.UNKNOWN || mutationRecord?.hasPendingMutation?.());
      const hadMotion=distance(startPos,pos)>=.05;
      const dispatched=Boolean(hadEdits || uncertain || op._dispatched || r.dispatched || (r.inputsSent??0)>0 || hadMotion);
      const dispatch=dispatched?'sent':'notSent';
      const effects=uncertain ? FX.UNKNOWN : !hadEdits && (!hadMotion || r.reason==='interrupted') ? FX.CONFIRMED
        : r.effects ?? (hadEdits && !r.reached?FX.PARTIAL:FX.CONFIRMED);
      const evidence={pos,edits,dispatch,effects,
        ...(r.pendingWrite && {pendingWrite:r.pendingWrite}),timing:r.timing??timing()};
      op._mutated||=hadEdits;
      mutationRecord?.recordObservedPose?.(pos);
      mutationRecord?.recordEdits?.(edits);
      try { guard(); }
      catch (err) {
        if (!op.signal.aborted) throw err;
        const abort=abortReason(op.signal);
        throw new ContractError(abort.code,abort.message,{hint:abort.hint,details:{...abort.details,...evidence,
          effects:uncertain ? FX.UNKNOWN : hadEdits && !r.reached ? FX.PARTIAL : FX.CONFIRMED}});
      }
      if (hazard) {
        const current=this.currentHazard();
        if (FATAL_HAZARDS.has(current) && current!==hazard) throw switchedHazard(hazard,current);
        if (r.vitalOutcome==='no_op' || r.ascentProgress) return { ...r,timing:evidence.timing };
        const motion=new Locomotion({ t:this.terrain(),bot,source:this });
        if (current || (hazard==='drowning' && !motion.t.breathable(motion.eye()))) {
          throw new ContractError(E.NO_PATH,'Vital escape has not reached safety.',{ details:{ reason:'no_escape',hazard } });
        }
        if (!r.reached && r.reason==='hazard_changed') return { ...r,timing:evidence.timing,status:'blocked',partial:false,effects:FX.CONFIRMED,
          dispatch:'notSent',wholeCallNotSent:true,vitalOutcome:'no_op' };
      }
      const meta={
        ...(r.vitalOutcome!==undefined && { vitalOutcome:r.vitalOutcome }),
        ...(r.diagnosis!==undefined && { diagnosis:r.diagnosis }),
        ...(r.frontier!==undefined && { frontier:r.frontier }),
        ...(r.retryOn!==undefined && { retryOn:r.retryOn }),
        ...(args.work && { selected:r.reached ? r.selected : null,coveredIds:r.coveredIds??[] }),
      };
      if (!r.reached || uncertain) {
        return {
          status:uncertain ? 'unconfirmed' : hadEdits ? 'partial' : 'blocked',
          reached:false,
          ...evidence,
          distance:r.distance ?? null,
          ...(dispatch==='notSent' && { wholeCallNotSent:true }),
          reason:r.reason ?? (uncertain?'unconfirmed_edit':'no_path'),
          ...meta,
        };
      }
      return {
        status:'ok',
        reached:true,
        ...evidence,
        distance:r.distance ?? 0,
        ...meta,
      };
    },'mc.move',args.work?.targets[0]??args.to??args.near);
  }

  async _atomicHandSwap(bot,source,op,onAccepted) {
    const hb=Number.isInteger(bot.quickBarSlot) && bot.quickBarSlot>=0 && bot.quickBarSlot<=8 ? bot.quickBarSlot : 0;
    const sent=dispatchInput(op,()=>bot.clickWindow(source,hb,2));
    if (sent!==false) onAccepted?.();
    op._mutated=true;
    await op.wait(sent);
    if (bot.quickBarSlot!==hb) {
      if (typeof bot.setQuickBarSlot==='function') await op.wait(dispatchInput(op,()=>bot.setQuickBarSlot(hb)));
      else if (typeof bot._client?.write==='function') {
        const w=dispatchInput(op,()=>bot._client.write('held_item_slot',{ slotId:hb }));
        if (w!==false) bot.quickBarSlot=hb;
      }
    }
    return sent;
  }
  async _unequipHand(op) {
    const { bot,guard,wait }=op;
    const prevHandSlot=handSlot(bot);
    const isSlotEmpty=slot=>this.ledger.item(slot)==null && bot.inventory?.slots?.[slot]==null;
    const emptyHotbarSlot=(prevHandSlot!=null && prevHandSlot>=36 && prevHandSlot<=44 && isSlotEmpty(prevHandSlot)
      ? prevHandSlot : null) ?? Array.from({ length:9 },(_,i)=>36+i).find(isSlotEmpty) ?? null;
    if (emptyHotbarSlot!=null) {
      const targetQuickBar=emptyHotbarSlot-36;
      if (handSlot(bot)!==emptyHotbarSlot || bot.quickBarSlot!==targetQuickBar) {
        if (typeof bot.setQuickBarSlot==='function') {
          await wait(dispatchInput(op,()=>bot.setQuickBarSlot(targetQuickBar)));
          op._mutated=true;
        } else if (typeof bot._client?.write==='function') {
          const sent=dispatchInput(op,()=>bot._client.write('held_item_slot',{ slotId:targetQuickBar }));
          if (sent!==false) {
            op._mutated=true;
            bot.quickBarSlot=targetQuickBar;
            bot.heldItem=bot.inventory?.slots?.[emptyHotbarSlot] ?? null;
          }
        }
      }
      return true;
    }
    if (typeof bot.unequip==='function' && !bot.currentWindow) {
      await this.withPinnedWindowClick(this.inventoryWindow(bot.inventory,op),async pin=>{
        try {
          await wait(dispatchInput(op,()=>bot.unequip('hand')));
          op._mutated=true;
        } catch (err) {
          guard();
          if (pin.blocked) throw notSent(error(E.BODY_BUSY,'Inventory window changed before unequip click.'));
          throw err;
        }
        guard();
        if (pin.blocked) throw notSent(error(E.BODY_BUSY,'Inventory window changed before unequip click.'));
      });
      if (bot._syncWindow) {
        await this.syncPlayerInventory(op,()=>!this.ledger.item(handSlot(bot)) && !bot.heldItem,400);
      }
      return true;
    }
    return false;
  }
  async equip(item,op) {
    const { bot,guard,wait }=op;
    guard();
    const targetVariant=itemVariantKey(item);
    const heldLedger=this.ledger.item(handSlot(bot));
    if (bot.heldItem?.slot===item.slot && itemVariantKey(bot.heldItem)===targetVariant &&
        heldLedger && itemVariantKey(heldLedger)===targetVariant) return;
    const moved=item.slot<36 || item.slot>44;
    let targetItem=item;
    if (moved && this.ledger.inventoryStateStale && bot._syncWindow) {
      await this.syncPlayerInventory(op,null,400);
      targetItem=this.authoritativeItems(bot).find(i=>i.slot===item.slot && itemVariantKey(i)===targetVariant) ??
        this.authoritativeItems(bot).find(i=>itemVariantKey(i)===targetVariant) ??
        this.authoritativeItems(bot).find(i=>i.name===item.name) ?? item;
    }
    const curHand=handSlot(bot);
    const needsClickMove=!(curHand>=36 && curHand<=44 && targetItem.slot>=36 && targetItem.slot<=44);
    const at=this.session.slotReceipt, {mutationRecord}=op;
    const verified=()=>{
      const cur=this.ledger.item(handSlot(bot));
      return Boolean(cur && itemVariantKey(cur)===itemVariantKey(targetItem) &&
        (!bot.heldItem || itemVariantKey(bot.heldItem)===itemVariantKey(targetItem)));
    };
    let mutation;
    if (needsClickMove) {
      if (bot.currentWindow) {
        throw notSent(error(E.BODY_BUSY,'Cannot equip from non-hotbar slot while another window is open.'));
      }
      await this.withPinnedWindowClick(this.inventoryWindow(bot.inventory,op),async pin=>{
        const sent=()=>{
          if (!pin.blocked || pin.sent) mutation=mutationRecord?.beginMutation?.({kind:'equip',slot:targetItem.slot});
        };
        try {
          if (targetItem.slot>=9 && targetItem.slot<=35 && typeof bot.clickWindow==='function') {
            await this._atomicHandSwap(bot,targetItem.slot,op,sent);
          } else {
            const dispatch=dispatchInput(op,()=>bot.equip(targetItem,'hand'));
            if (dispatch!==false) sent();
            await wait(dispatch);
          }
          op._mutated=true;
        } catch (err) {
          if (mutation && pin.blocked && !pin.sent) mutationRecord?.rejectMutation?.(mutation,'window_stale');
          else if (mutation && this.session.slotReceipt>at && verified()) mutationRecord?.confirmMutation?.(mutation);
          guard();
          if (pin.blocked) throw notSent(error(E.BODY_BUSY,'Inventory window changed before equip click.'));
          throw err;
        }
        guard();
        if (pin.blocked) throw notSent(error(E.BODY_BUSY,'Inventory window changed before equip click.'));
      });
    } else {
      await wait(dispatchInput(op,()=>bot.equip(targetItem,'hand')));
      op._mutated=true;
      guard();
    }
    // Moving a stack via clicks can be predicted with no changed-slot reply.
    // Reconcile its new slot before taking any debit baseline.
    if (moved && bot._syncWindow) await this.syncPlayerInventory(op,verified,400);
    if (mutation && this.session.slotReceipt>at && verified()) mutationRecord?.confirmMutation?.(mutation);
  }
  authoritativeItems(bot,start=9,end=46) {
    return bot.inventory.slots.slice(start,end).filter(i=>i && this.ledger.item(i.slot)?.name===i.name);
  }
  miningChoice(block,{bot},{requirePick=false,requireHarvestTool=false,requireDrops=false,harvestToolNames=null,medium}={}) {
    const def=bot.registry.blocksByName[block?.name];
    const eligible=item=>(
      !!def?.harvestTools?.[item?.type] ||
      (harvestToolNames && item?.name && harvestToolNames.has(item.name)) ||
      (block?.canHarvest ? Boolean(block.canHarvest(item?.type??null)) : !def?.harvestTools && !harvestToolNames)
    ) && (!requireDrops||this.dropNames(block.name,item).size>0);
    const items=this.authoritativeItems(bot).filter(i=>!(requireDrops||requireHarvestTool)||eligible(i));
    const held=items.find(i=>i.slot===handSlot(bot) && i.name===bot.heldItem?.name);
    const needsEquipment=(requireDrops||requireHarvestTool)&&!requirePick&&!eligible(null);
    if(needsEquipment&&!items.length)return {reason:'pickaxe_tier',costMs:Infinity};
    const priced=needsEquipment?{name:block.name,hardness:block.hardness,
      digTime:(type,...args)=>type===null?Infinity:block.digTime?.(type,...args)}:block;
    const head=this.authoritativeItems(bot,5,6)[0];
    return chooseMiningTool({block:priced,items,held,requirePick,requireHarvestTool,harvestTools:def?.harvestTools,harvestToolNames,
      grounded:medium?.grounded??bot.entity.onGround!==false,
      submerged:medium?.submerged??this.terrain().at(vec(bot.entity.position).offset(0,bot.entity.eyeHeight??1.62,0)).isWater,
      effects:bot.entity.effects,helmetEffects:head?.enchants,
      itemsByName:bot.registry?.itemsByName ?? this.data.itemsByName});
  }
  missingPick(name) {
    return new ContractError(E.BAD_ARGUMENT,'A suitable pickaxe is required for '+name+'.',{
      details:{reason:'pickaxe_tier'},hint:'Craft or equip a pickaxe of the required tier.',
    });
  }
  async prepareMining(target,op,requirePick,requireDrops,requireHarvestTool=false,harvestToolNames=null) {
    const choice=this.miningChoice(target,op,{requirePick,requireDrops,requireHarvestTool,harvestToolNames});
    if (choice.reason==='pickaxe_tier') throw this.missingPick(target.name);
    if (!Number.isFinite(choice.timeMs)) throw error(E.BAD_ARGUMENT,'Block cannot be broken.');
    if (choice.swap) {
      if (choice.item) await this.equip(choice.item,op);
      else await this._unequipHand(op);
      op.guard();
    }
    const held=op.bot.heldItem, ledgerHeld=this.ledger.item(handSlot(op.bot));
    const matchesChoice=choice.item
      ? (held?.name===choice.item.name && ledgerHeld?.name===held?.name &&
          (!choice.item.nbt || itemVariantKey(ledgerHeld)===itemVariantKey(choice.item)))
      : (!held && !ledgerHeld);
    if (!matchesChoice) {
      const err=uncertain(xyz(target.position),'Mining tool equip was not confirmed.');
      err.details.reason=requirePick?'unconfirmed_pickaxe':'unconfirmed_equip';
      throw err;
    }
  }
  workHit(mode,pos,bot,opts) {
    return this.geometry().hit(mode,WorldGeometry.pose(bot.entity),pos,opts);
  }
  sendLookPacket(yaw,pitch,op) {
    const {bot,guard}=op;
    guard();
    if(!bot.entity || typeof bot._client?.write!=='function')return;
    bot.entity.yaw=yaw;bot.entity.pitch=pitch;
    if(dispatchInput(op,()=>bot._client.write('look',{yaw:(Math.PI-yaw)*180/Math.PI,
      pitch:-pitch*180/Math.PI,onGround:!!bot.entity.onGround}))===false)
      throw notSent(error(E.OUT_OF_REACH,'The server-facing rotation was not dispatched.'));
  }
  async aimOnWire(point,op,{yawHint,pitchHint}={}) {
    const {bot,wait,guard}=op;
    if(Number.isFinite(yawHint) || Number.isFinite(pitchHint)) {
      if(typeof bot.look!=='function')throw notSent(error(E.NO_PLACEMENT_POSE,'This host cannot orient a placement.'));
      const [yaw,pitch]=lookAngles(bot.entity,point);
      await wait(dispatchInput(op,()=>bot.look(yawHint??yaw,pitchHint??pitch,true)));
    } else await wait(dispatchInput(op,()=>bot.lookAt(vec(point),true)));
    guard();
    const [yaw,pitch]=lookAngles(bot.entity,point);
    this.sendLookPacket?.(yawHint??yaw,pitchHint??pitch,op);
  }
  placementGeometry(packet) {
    const {pos,block}=packet, t=this.terrain();
    const spec=packet.placementSpec??packet.spec??((packet.props || !t.describe(block).isFullBlock &&
      block!=='torch' && block!=='soul_torch')?compilePlacementSpec(t,{pos,block,props:packet.props??packet.footprint
        ?.find(f=>key(f.pos)===key(pos))?.expectedProps}):null);
    const footprint=packet.footprint??spec?.footprint;
    const opts={placementSpec:spec,footprint,
      clickHeight:packet.clickHeight,delta:packet.delta,
      yawHint:packet.yawHint??packet.pose?.yawHint,pitchHint:packet.pitchHint??packet.pose?.pitchHint,nonFull:packet.nonFull};
    const cells=placementCells(pos,opts);
    if(!cells || spec?.block && spec.block!==block || spec?.footprint && (cells.length!==spec.footprint.length ||
       !spec.footprint.every(f=>cells.some(p=>key(p)===key(f.pos)))))
      throw notSent(error(E.BAD_ARGUMENT,'Placement footprint does not match the block and anchor.'));
    return {opts,cells,footprint};
  }
  authorizePlacementCells(cells,dimension) {
    const policy=this.navigationPort?.blockPolicy??this.blockPolicy, profile=this.navigationPort?.profile??this.profile.name;
    const t=this._placementTerrain();
    for(const pos of cells) {
      if(this.isProtectedCell(pos,dimension))throw notSent(error(E.PROTECTED_REGION,'Placement footprint intersects a protected region.'));
      const target=t.at(pos), request={action:'place',worldProfile:profile,dimension,pos,isTargetEmpty:target.isAir===true};
      if(target.loaded && target.isAir && !target.isHazard) {
        policy.assertWrite(request);
        continue;
      }
      throw notSent(error(E.NO_PLACEMENT_POSE,'Placement footprint is not empty.'));
    }
    return t;
  }
  placeHit(pos,bot,allowSupport,sneaking,witness,options={}) {
    const geometry=options.placementTerrain?new WorldGeometry(options.placementTerrain):this.geometry(), pose=WorldGeometry.pose(bot.entity);
    // The input reaches the server before our crouch metadata may come back.
    // Until it does, use a point valid at both observed and crouched eye heights.
    const crouchAccept=sneaking&&pose.eyeHeight>1.27 ? hit=>geometry.hit('place',
      {...pose,eyeHeight:1.27,height:1.5},pos,{...options,allowSupport,witness:hit}) : null;
    const customAccept=options.acceptHit ?? null;
    const acceptHit=(crouchAccept && customAccept)
      ? hit=>Boolean(customAccept(hit) && crouchAccept(hit))
      : (crouchAccept ?? customAccept ?? undefined);
    return geometry.ready('place',pose,pos,{...options,allowSupport,witness,jump:Boolean(options.allowJump ?? options.jump),sneak:sneaking,acceptHit});
  }
  aimPlacement(hit,op) {
    return this.aimOnWire(hit.point,op,hit);
  }
  placementOrientationMatches(bot,hit) {
    const {yaw,pitch}=bot.entity, d=yaw-hit.yawHint;
    return (!Number.isFinite(hit.yawHint) || Math.abs(Math.atan2(Math.sin(d),Math.cos(d)))<.06) &&
      (!Number.isFinite(hit.pitchHint) || Math.abs(pitch-hit.pitchHint)<.06);
  }
  async prepareJumpPlacement(op,hit,options={}) {
    const {
      pos=null,
      placePos=null,
      targetPos:optTargetPos=null,
      pose=null,
      allowSupport=undefined,
      sneaking=false,
      opts=null,
      hitOpts=null,
      placementTerrain=null,
      dimension=null,
      deferJumpRelease=false,
      timeoutMs=1100,
    }=options ?? {};
    const { bot,guard,signal }=op;
    guard();
    const resolvedPlacePos=placePos ?? pos ?? hit?.pos ?? optTargetPos ??
      (hit?.support && hit?.normal ? offset(hit.support,hit.normal.x,hit.normal.y,hit.normal.z) : null);
    const mergedHitOpts={
      ...(opts ?? {}),
      ...(hitOpts ?? {}),
    };
    const rawSupportFn=typeof allowSupport==='function'
      ? allowSupport
      : (typeof mergedHitOpts.allowSupport==='function' ? mergedHitOpts.allowSupport : undefined);
    const enforceTargetSupport=Boolean(
      optTargetPos && resolvedPlacePos && !samePoint(optTargetPos,resolvedPlacePos) && !mergedHitOpts.placementSpec?.inPlaceMerge
    );
    const supportFn=enforceTargetSupport
      ? (target,support)=>samePoint(support,optTargetPos) && (!rawSupportFn || rawSupportFn(target,support))
      : rawSupportFn;
    const startY=pose?.stand?.y ?? bot.entity.position.y;
    const targetDim=dimension ?? bot.game?.dimension;
    // Pre-aim while grounded before triggering jump so airborne ticks only need a fast wire look correction.
    if (hit?.point) {
      await this.aimPlacement(hit,op); guard();
    } else if (resolvedPlacePos) {
      await this.aimPlacement({ point:offset(cell(resolvedPlacePos),0.5,0,0.5) },op); guard();
    }
    for (const k of ['forward','back','left','right','sprint']) bot.setControlState?.(k,false);
    dispatchInput(op,()=>bot.setControlState('jump',true));
    let resolvedHit=null;
    let sawAirborne=false;
    const airborneFail=()=>new ContractError(E.OUT_OF_REACH,'Placement face could not be matched while airborne.',{
      details:{ dispatch:'notSent',reason:'out_of_reach',jumpDispatched:true },
    });
    try {
      await new Promise((resolve,reject)=>{
        let timer, poll, settled=false;
        const done=(err=null,val=null)=>{
          if (settled) return;
          settled=true;
          clearTimeout(timer);
          clearInterval(poll);
          signal.removeEventListener('abort',onAbort);
          if (typeof bot.off==='function') bot.off('physicsTick',onTick);
          else bot.removeListener?.('physicsTick',onTick);
          if (err) reject(err);
          else resolve(val);
        };
        const onAbort=()=>done(abortReason(signal));
        const checkTick=()=>{
          try {
            guard();
            if (targetDim!=null && bot.game?.dimension!==targetDim) {
              done(error(E.EPOCH_STALE,'Dimension changed during jump placement.'));
              return;
            }
            if (bot.entity.position.y<=startY+0.1) {
              if (sawAirborne && bot.entity.onGround===true && bot.entity.position.y<=startY+0.05) {
                done(airborneFail());
              }
              return;
            }
            sawAirborne=true;
            const live=resolvedPlacePos
              ? this.placeHit(resolvedPlacePos,bot,supportFn,Boolean(sneaking),undefined,{
                ...mergedHitOpts,
                ...(placementTerrain && { placementTerrain }),
                jump:false,
                allowJump:false,
              })
              : null;
            if (!live) return;
            const refPt=live.point ?? hit?.point;
            const [calcYaw,calcPitch]=refPt ? lookAngles(bot.entity,refPt) : [bot.entity.yaw,bot.entity.pitch];
            const tyaw=Number.isFinite(live.yawHint) ? live.yawHint : (Number.isFinite(hit?.yawHint) ? hit.yawHint : calcYaw);
            const tpitch=Number.isFinite(live.pitchHint) ? live.pitchHint : (Number.isFinite(hit?.pitchHint) ? hit.pitchHint : calcPitch);
            const dYaw=Math.abs(Math.atan2(Math.sin(tyaw-bot.entity.yaw),Math.cos(tyaw-bot.entity.yaw)));
            const dPitch=Math.abs(tpitch-bot.entity.pitch);
            if (dYaw>0.05 || dPitch>0.05) {
              this.sendLookPacket?.(tyaw,tpitch,op);
            }
            resolvedHit=live;
            done(null,live);
          } catch (err) {
            done(err);
          }
        };
        const onTick=()=>checkTick();
        bot.on?.('physicsTick',onTick);
        signal.addEventListener('abort',onAbort,{ once:true });
        timer=setTimeout(()=>done(airborneFail()),timeoutMs);
        poll=setInterval(checkTick,15);
        if (signal.aborted) onAbort();
        else checkTick();
      });
    } finally {
      if (!deferJumpRelease || !resolvedHit) {
        bot.setControlState?.('jump',false);
        if (bot.jumpQueued) bot.jumpQueued=false;
      }
    }
    const out={ ...resolvedHit };
    Object.defineProperty(out,'hit',{ value:resolvedHit,enumerable:false,configurable:true });
    return out;
  }
  preparePlacement(packet,ctx) {
    return this.operation(ctx,async op=>{
      const {bot,guard}=op,{pos,block,pose,allowSupport}=packet;
      op._trackMutationOnly=true;
      const {opts,cells}=this.placementGeometry(packet), dimension=bot.game.dimension;
      const material=opts.placementSpec?.expectedItem??block;
      const placementTerrain=this.authorizePlacementCells(cells,dimension,opts);
      const item=this.authoritativeItems(bot).find(i=>i.name===material);
      if (!item) throw wholeNotSent(error(E.BAD_ARGUMENT,'No server-backed stack of '+block+' to equip.'));
      await this.equip(item,op); guard();
      let sneaking=false;
      const release=()=>{
        if (this.prepared?.packet===packet) this.prepared=null;
        if (pose.jumping) {bot.setControlState('jump',false);bot.jumpQueued=false;}
        if (sneaking) {bot.setControlState('sneak',false);sneaking=false;}
      };
      const needsSneak=hit=>isInteractiveBlock(this.blockAt(hit.support)??'');
      const sneak=()=>{
        if (!sneaking) {dispatchInput(op,()=>bot.setControlState('sneak',true));sneaking=true;}
      };
      let prepared=false;
      try {
        if (needsSneak(pose)) sneak();
        const geometry={...opts,placementTerrain};
        if (pose.jumping) {
          const initialHit=this.placeHit(pos,bot,allowSupport,sneaking,undefined,{...geometry,allowJump:true});
          if (initialHit && needsSneak(initialHit) && !sneaking) sneak();
          const { hit }=await this.prepareJumpPlacement(op,initialHit,{
            pos,pose,allowSupport,sneaking,opts,placementTerrain,dimension,deferJumpRelease:true,
          });
          guard();
          if (bot.game.dimension===dimension && hit && this.placementOrientationMatches(bot,hit)) {
            this.prepared={packet,guard,release,hit,sneaking,opts,cells,material,dimension};
            prepared=true;
            return release;
          }
        } else {
          const hit=this.placeHit(pos,bot,allowSupport,sneaking,undefined,geometry);
          if (hit && needsSneak(hit) && !sneaking) {
            sneak();
          }
          const finalHit=hit && needsSneak(hit) ? this.placeHit(pos,bot,allowSupport,sneaking,undefined,geometry) : hit;
          if (finalHit) {
            await this.aimPlacement(finalHit,op); guard();
            if (bot.game.dimension===dimension && this.placeHit(pos,bot,allowSupport,sneaking,finalHit,geometry) &&
                this.placementOrientationMatches(bot,finalHit)) {
              this.prepared={packet,guard,release,hit:finalHit,sneaking,opts,cells,material,dimension};
              prepared=true;
              return release;
            }
          }
        }
        throw error(E.NO_PLACEMENT_POSE,'No support face is reachable from the actual eye position.');
      } finally {if(!prepared)release();}
    });
  }
  placementInput(packet,ctx) {
    ctx.guard();
    if (this.prepared?.packet!==packet || packet.epoch!==this.epoch) throw interrupted();
    const {guard,hit,sneaking,opts,cells,material,dimension}=this.prepared, bot=this.bot;
    guard();
    if(bot.game.dimension!==dimension)throw interrupted();
    const placementTerrain=this.authorizePlacementCells(cells,dimension,opts);
    const live=this.placeHit(packet.pos,bot,packet.allowSupport,sneaking,hit,{...opts,placementTerrain});
    const support=live && this.rawBlock(live.support);
    if (!support || !this.placementOrientationMatches(bot,hit) ||
        bot.heldItem?.name!==material || this.ledger.item(handSlot(bot))?.name!==material)
      throw error(E.NO_PLACEMENT_POSE,'Placement pose or held stack changed.');
    guard();
    return ()=>dispatchInput(ctx,()=>{
      const projected=this.session.projectedPlaces;
      for(const p of cells)projected.add(key(p));
      const sent=bot._genericPlace(support,vec(live.normal),{forceLook:'ignore',swingArm:'right',delta:vec(live.delta)});
      if(sent===false)for(const p of cells)projected.delete(key(p));
      else if (ctx && typeof ctx==='object') ctx._mutated=true;
      return sent;
    });
  }
  sendPlacement(packet,ctx) {
    const prepared=this.prepared;
    if(prepared?.packet!==packet || !prepared.opts?.footprint)return this.placementInput(packet,ctx)();
    // Direct physical callers can opt into the same authoritative fence as
    // skill callers. The adapter's placementInput returns only the send thunk.
    const {footprint}=prepared.opts, {material,dimension}=prepared;
    const send=this.placementInput(packet,ctx);
    return this.verifier.place({epoch:packet.epoch,pos:packet.pos,expectedState:packet.block,expectedItem:material,
      before:this.authoritativeCount(material),signal:ctx.signal,footprint,mutationRecord:ctx.mutationRecord,
      receiptScope:p=>this.dimension()===dimension && (p.dimension===undefined || p.dimension===dimension),
      beforeSend:()=>{ctx.guard();this.authorizePlacementCells(prepared.cells,dimension,prepared.opts);}},send);
  }

  inDigReach(bot,b) { return Boolean(b && this.workHit('dig',b.position,bot)); }
  workWitness(mode,pos,bot,block,{view=this.terrain(),prior,recheck=false}={}) {
    if (view.isWriteFenced(pos) || view.at(pos).fenced) return {ok:false,reason:'write_fence',blockerPos:pos};
    const pose={...WorldGeometry.pose(bot.entity),feet:xyz(bot.entity.position)}, geom=new WorldGeometry(view);
    const scope={epoch:this.epoch,dimension:bot.game?.dimension,sectionRev:this.worldQuery.localSectionRev(pos,1),
      stateId:block.stateId,name:block.name,cellKey:key(pos)};
    if (!recheck && prior && Object.keys(scope).every(k=>scope[k]===prior[k]) &&
        samePoint(prior.pose.feet,pose.feet) && prior.pose.eyeHeight===pose.eyeHeight)
      return {ok:true,witness:prior};
    // Dispatch must still agree with the aimed face, even when a section
    // revision or a physics tick invalidated the saved pose.
    const hit=recheck && geom.hit(mode,pose,pos,{witness:prior.hit,normal:prior.hit.normal});
    const reach=hit ? {ok:true,hit} : geom.diagnoseHit(mode,pose,pos);
    if (!reach.ok) return reach;
    if (recheck && !hit) return {ok:false,reason:'no_approach_stance',blockerPos:pos};
    return {ok:true,witness:{...scope,pose,hit:reach.hit}};
  }
  async approachBlock(pos,name,op,{mode='dig',exclude,accept=null,direct=false}={}) {
    const {bot,guard}=op;
    const view=this.terrain();
    const accepted=b=>{
      const reason=changedDigTarget(b,accept?undefined:normalize(name));
      if (reason) return {ok:false,reason};
      const verdict=accept?.(b);
      return verdict===false ? {ok:false,reason:'target_changed'} : verdict===true || verdict==null ? {ok:true} : verdict;
    };
    const observe=()=>{
      const current=this.rawBlock(pos), state=accepted(current);
      if (!state.ok) return {...state,blockerPos:pos};
      const witness=this.workWitness(mode,pos,bot,current,{view});
      const feet=cell(bot.entity.position), y=view.surfaceAt(feet)??feet.y;
      return witness.ok && exclude?.has(key({...feet,y})) ? {ok:false,reason:'no_approach_stance'} : witness;
    };
    const initial=observe();
    if (initial.ok || direct || !['out_of_reach','occluded','no_approach_stance'].includes(initial.reason) ||
        distance(bot.entity.position,offset(pos,.5,.5,.5))>8) return initial;
    const rawGoal=Goals.reachFace([pos],mode,view,{accept:(_,b)=>accepted(b).ok,exclude});
    const goal=Goals.withLeash(rawGoal,{ pos:xyz(bot.entity.position),radius:8 });
    const result=await this.runNavigation(goal,{mode:'safe',maxBreak:0,maxPlace:0,allowOpenDoors:false},{
      ...op,
      timeoutMs:Math.min(op.timeoutMs ?? 5000,5000),
    });
    guard();
    const live=observe();
    if (live.reason!=='out_of_reach' || result.reached) return live;
    return {ok:false,reason:'no_approach_stance',...(result.diagnosis?.blocker && {blockerPos:result.diagnosis.blocker})};
  }
  async pickup(opts={},op={}) {
    return this.pickupController.pickup(opts ?? {}, op ?? {});
  }
  coupledDigCells(block,pos) {
    const desc=this.terrain().describe(block);
    const name=desc.name ?? block?.name;
    if (!name) return [pos];
    const props=desc.properties ?? {};
    const def=this.data.blocksByName[name];
    const hasHalf=def?.states?.some(s=>s.name==='half' && s.values?.includes('upper')) || name.endsWith('_door');
    if (hasHalf) {
      const dy=props.half==='upper' ? -1 : 1;
      return [pos,{ x:pos.x,y:pos.y+dy,z:pos.z }];
    }
    const hasPart=def?.states?.some(s=>s.name==='part' && s.values?.includes('head')) || name.endsWith('_bed');
    if (hasPart) {
      const dirs={ north:[0,-1],south:[0,1],west:[-1,0],east:[1,0] };
      const [dx,dz]=dirs[props.facing] ?? [0,-1];
      const sign=props.part==='head' ? -1 : 1;
      return [pos,{ x:pos.x+dx*sign,y:pos.y,z:pos.z+dz*sign }];
    }
    return [pos];
  }
  compatibleDigTarget(target,live,op,{ requirePick=false, requireHarvestTool=false, requireDrops=false, harvestToolNames=null }={}) {
    const { bot }=op;
    const lName=live ? normalize(live.name) : null;
    const changed=changedDigTarget(live);
    if (changed) return { ok:false, reason:changed };
    if (['water','lava'].includes(lName) || HAZARDOUS_DIG_BLOCKS.has(lName)) return { ok:false, reason:'target_changed' };
    const diggable=Boolean(live.diggable ?? bot.registry.blocksByName[live.name]?.diggable);
    if (!diggable) return { ok:false, reason:'unbreakable' };
    const tName=normalize(target.name);
    const sameClass=live.name===target.name || lName===tName ||
      (STONE_CLASS_BLOCKS.has(tName) && STONE_CLASS_BLOCKS.has(lName)) ||
      (DIRT_CLASS_BLOCKS.has(tName) && DIRT_CLASS_BLOCKS.has(lName)) ||
      (SAND_CLASS_BLOCKS.has(tName) && SAND_CLASS_BLOCKS.has(lName)) ||
      Boolean(live.material && target.material && live.material===target.material && !isInteractiveBlock(live.name));
    if (!sameClass) return { ok:false, reason:'target_changed' };
    const choice=this.miningChoice(live,op,{ requirePick, requireDrops, requireHarvestTool, harvestToolNames });
    if (choice.reason==='pickaxe_tier') return { ok:false, reason:'needs_tool', live };
    if (!Number.isFinite(choice.timeMs)) return { ok:false, reason:'unbreakable', live };
    return { ok:true, live };
  }
  _quoteDigTarget(bot,pos,op={},opts={}) {
    const view=opts.view ?? this.terrain();
    const raw=opts.block ?? this.rawBlock(pos);
    const items=this.authoritativeItems(bot);
    const held=items.find(i=>i.slot===handSlot(bot) && i.name===bot.heldItem?.name) ?? null;
    const helmetEffects=this.authoritativeItems(bot,5,6)[0]?.enchants ?? [];
    const blockName=raw?.name ?? view.at(pos)?.name ?? null;
    const botDef=blockName ? bot.registry?.blocksByName?.[blockName] : null;
    const mcDef=blockName ? this.data.blocksByName?.[blockName] : null;
    const blockForQuote=raw
      ? (raw.hardness==null
          ? {
              ...raw,
              hardness:botDef?.hardness ?? mcDef?.hardness ?? 1.5,
              diggable:raw.diggable ?? botDef?.diggable ?? mcDef?.diggable ?? true,
              material:raw.material ?? botDef?.material ?? mcDef?.material,
              harvestTools:raw.harvestTools ?? botDef?.harvestTools ?? mcDef?.harvestTools,
              ...(typeof raw.digTime==='function' ? { digTime:raw.digTime.bind(raw) } : {}),
            }
          : raw)
      : undefined;
    const hasHarvestTools=Boolean(botDef?.harvestTools || mcDef?.harvestTools || opts.harvestToolNames);
    const basePose=WorldGeometry.pose(bot.entity);
    const pose={
      ...basePose,
      ...(bot.entity?.onGround!==undefined && { onGround:bot.entity.onGround }),
      airSupply:this.ownAirSupply(bot),
      oxygenLevel:this.ownOxygenLevel(),
    };
    const toolContext={
      items,
      held,
      helmetEffects,
      effects:bot.entity?.effects ?? {},
      airSupply:pose.airSupply,
      oxygenLevel:pose.oxygenLevel,
      block:blockForQuote,
    };
    return quoteDig(view,pose,pos,toolContext,{
      mcData:bot.registry ?? this.data,
      worldProfile:this.profile.name,
      dimension:bot.game?.dimension ?? this.session?.dimension ?? 'overworld',
      block:blockForQuote,
      dropNames:(n,item)=>this.dropNames(n,item),
      requirePick:Boolean(opts.requirePick),
      requireDrops:Boolean(opts.requireDrops),
      requireHarvestTool:Boolean(opts.requireHarvestTool || (opts.requireDrops && hasHarvestTools)),
      harvestToolNames:opts.harvestToolNames ?? null,
      emergencyBreath:Boolean(opts.emergencyBreath),
      autoApproach:opts.autoApproach!==false,
      allowFinalDurability:opts.allowFinalDurability!==false,
      reserveFinalWhenSpare:opts.reserveFinalWhenSpare!==false,
      blockPolicy:opts.blockPolicy ?? null,
      isProtectedCell:opts.isProtectedCell ?? null,
      verifiedHit:opts.verifiedHit,
    });
  }
  async cutBlock(target,pos,op,authorize,verifier,{requirePick=false,requireHarvestTool=false,requireDrops=false,harvestToolNames=null,expectedBlock,witness,afterBreak}={}) {
    const {bot,guard,signal,wait}=op;
    const checkTarget=()=>{
      guard();
      const live=this.rawBlock(pos);
      const changed=changedDigTarget(live,expectedBlock);
      if (changed) throw notSent(new ContractError(E.OUT_OF_REACH,'Dig target changed.',{
        details:{reason:changed,block:live?.name??null},
      }));
      if (live.name===target.name && live.stateId===target.stateId) return live;
      const compat=this.compatibleDigTarget(target,live,op,{requirePick,requireHarvestTool,requireDrops,harvestToolNames});
      if (!compat.ok) {
        if (compat.reason==='needs_tool') throw notSent(this.missingPick(live?.name ?? target.name));
        throw notSent(new ContractError(E.OUT_OF_REACH,'Dig target changed.',{details:{reason:compat.reason}}));
      }
      return compat.live;
    };
    const initialTarget=checkTarget();
    await this.prepareMining(initialTarget,op,requirePick,requireDrops,requireHarvestTool,harvestToolNames);
    const readyTarget=checkTarget();
    const liveQuote=(block,view,verifiedHit)=>this._quoteDigTarget(bot,pos,op,{
      view,block,verifiedHit,requirePick,requireHarvestTool,requireDrops,harvestToolNames,autoApproach:false,
      emergencyBreath:Boolean(op.isReflex && op.reflexHazard==='drowning'),
    });
    const checkQuote=(quote,block)=>{
      if (quote.ok) return;
      if (quote.reason==='write_fence') throw notSent(new ContractError(E.BODY_BUSY,'Cell is write-fenced.',{details:{reason:'write_fence',pos}}));
      if (quote.reason==='needs_tool') throw notSent(this.missingPick(block.name));
      if (['out_of_reach','occluded','no_approach_stance'].includes(quote.reason))
        throw notSent(new ContractError(E.OUT_OF_REACH,'Cannot reach target from the actual stance.',{details:{
          reason:quote.reason,...(quote.blockerPos && {blockerPos:quote.blockerPos}),...(quote.occluderPos && {occluderPos:quote.occluderPos}),
        }}));
      throw notSent(new ContractError(E.BODY_BUSY,`Unsafe dig target (${quote.reason}).`,{details:{pos,reason:quote.reason}}));
    };
    const ready=this.workWitness('dig',pos,bot,readyTarget,{prior:witness});
    checkQuote(ready,readyTarget);
    const hit=ready.witness.hit;
    checkQuote(liveQuote(readyTarget,undefined,hit),readyTarget);
    if (op.softYieldSignal?.aborted) {
      throw notSent(error(E.INTERRUPTED,'Dig yielded to owner.',{
        reason:'yielded_to_owner',
        dispatch:'notSent',
        wholeCallNotSent:true,
        effects:FX.CONFIRMED,
      }));
    }
    await wait(dispatchInput(op,()=>bot.lookAt(vec(hit.point),true))); guard();
    const followup=afterBreak?.();
    const digKey=key(pos);
    let digKeyActive=false;
    let digSent=false;
    const activeSession=this.session;
    if(!op?.isReflex)this.recordForegroundAnchor(this.session,bot,{targetPos:pos,itemNames:this.dropNames(readyTarget.name,bot.heldItem),provisional:true});
    try {
      await verifier.verifyDig({epoch:this.epoch,pos,prevStateId:readyTarget.stateId,signal,
        mutationRecord:op.mutationRecord,beforeSend:()=>{
        if (op.softYieldSignal?.aborted) {
          throw error(E.INTERRUPTED,'Dig yielded to owner.',{
            reason:'yielded_to_owner',
            dispatch:'notSent',
            wholeCallNotSent:true,
            effects:FX.CONFIRMED,
          });
        }
        const live=checkTarget();
        const view=this.terrain().withoutWriteFences(digKey);
        const reach=this.workWitness('dig',pos,bot,live,{view,prior:ready.witness,recheck:true});
        checkQuote(reach,live);
        checkQuote(liveQuote(live,view,reach.witness.hit),live);
        if (requirePick || requireHarvestTool || requireDrops) {
          const held=this.authoritativeItems(bot).find(i=>i.slot===handSlot(bot)&&i.name===bot.heldItem?.name);
          const harvestTools=bot.registry.blocksByName[live.name]?.harvestTools;
          const matchesToolName=Boolean(harvestToolNames && held?.name && harvestToolNames.has(held.name));
          const harvests=live.canHarvest
            ? Boolean(live.canHarvest(held?.type??null)) || !!harvestTools?.[held?.type] || matchesToolName
            : (!harvestTools && !harvestToolNames) || !!harvestTools?.[held?.type] || matchesToolName;
          if(!harvests || requirePick&&!held?.name.endsWith('_pickaxe') || requireDrops&&!this.dropNames(live.name,held).size)
            throw this.missingPick(live.name);
        }
        for (const cellPos of this.coupledDigCells(live,pos)) authorize(cellPos);
        guard();
        return live;
      }},live=>wait(dispatchInput(op,()=>{
        digSent=true;
        op._mutated=true;
        if (activeSession?.activeDigKeys && !digKeyActive) {
          digKeyActive=true;
          activeSession.activeDigKeys.set(digKey,(activeSession.activeDigKeys.get(digKey) ?? 0)+1);
        }
        return bot.dig763
          ? bot.dig(live,'ignore',vec(hit.normal),{ signal, ...(op.softYieldSignal && { softYieldSignal:op.softYieldSignal }) })
          : bot.dig(live,'ignore',vec(hit.normal));
      })),followup);
      if(!signal.aborted && !op?.isReflex)this.recordForegroundAnchor(this.session,bot,{targetPos:pos,itemNames:this.dropNames(readyTarget.name,bot.heldItem)});
    } catch (err) {
      if (!digSent && !op?.isReflex && activeSession?.foregroundAnchors) {
        activeSession.foregroundAnchors=activeSession.foregroundAnchors.filter(a=>!(a.provisional && key(a.targetPos)===digKey));
      }
      if (signal.aborted && digSent && err?.details?.dispatch!=='notSent') {
        const base=abortReason(signal);
        throw new ContractError(base.code,base.message,{
          hint:base.hint,
          details:{
            ...(err?.details && typeof err.details==='object' ? err.details : {}),
            ...(base.details && typeof base.details==='object' ? base.details : {}),
            pos,
            dispatch:'sent',
            effects:FX.UNKNOWN,
          },
        });
      }
      throw err;
    } finally {
      if (digKeyActive && activeSession?.activeDigKeys) {
        const next=(activeSession.activeDigKeys.get(digKey) ?? 0)-1;
        if (next>0) activeSession.activeDigKeys.set(digKey,next);
        else activeSession.activeDigKeys.delete(digKey);
      }
      if (signal.aborted && bot.targetDigBlock) bot.stopDigging();
    }
  }
  dropNames(name,item) {
    const silk=item?.enchants?.some(e=>e.name==='silk_touch');
    return new Set((this.data.blockLoot[name]?.drops??[]).filter(d=>!(silk?d.noSilkTouch:d.silkTouch)).map(d=>d.item));
  }
  digAt({x,y,z},ctx,authorizeCell,verifier=this.verifier) {
    return this.operation(ctx,async op=>{
      op._trackMutationOnly=true;
      const {bot,guard}=op,pos={x,y,z},target=this.rawBlock(pos);
      const withPlayerPos=res=>bot.entity?.position ? { ...res, playerPos:xyz(bot.entity.position) } : res;
      const blockBlocked=(reason,blockName=null,{blockerPos,occluderPos}={})=>withPlayerPos({
        status:reason==='write_fence'?'unconfirmed':'blocked',pos,block:blockName,dug:false,broken:false,obtained:0,
        effects:reason==='write_fence'?FX.UNKNOWN:FX.CONFIRMED,dispatch:'notSent',reason,
        ...(blockerPos && {blockerPos}),...(occluderPos && {occluderPos}),
      });
      const expectedBlock=ctx.expectedBlock===undefined ? undefined : normalize(ctx.expectedBlock);
      const changed=changedDigTarget(target,expectedBlock);
      if (changed) return blockBlocked(changed,target?.name??null);
      const normName=normalize(target.name);
      if (['water','lava'].includes(normName) || !(target.diggable??bot.registry.blocksByName[target.name]?.diggable)) {
        return blockBlocked('unbreakable',normName);
      }
      const name=target.name, requirePick=!!ctx.requirePick, requireDrops=!!ctx.requireDrops;
      const collect=ctx.collect ?? false, autoApproach=ctx.autoApproach ?? true;
      const view=this.terrain(), desc=view.at(pos);
      if (desc.fenced || view.isWriteFenced(pos)) {
        return blockBlocked('write_fence',name,{blockerPos:pos});
      }
      if (desc.isHazard || desc.isWater) return blockBlocked('unbreakable',name);
      if ((requirePick || requireDrops) &&
          this.miningChoice(target,op,{requirePick,requireDrops}).reason==='pickaxe_tier')
        return blockBlocked('needs_tool',name,{blockerPos:pos});

      const exclude=new Set();
      const deadline=Math.min(ctx.deadline??Infinity,Date.now()+(ctx.timeoutMs??30000));
      for (let attempt=0;attempt<2;attempt++) {
        const timeoutMs=deadline-Date.now();
        if (timeoutMs<=0) throw error(E.TIMEOUT,'Dig approach deadline expired.');
        const reach=await this.approachBlock(pos,name,{...op,timeoutMs},{
          exclude,direct:ctx.direct || !autoApproach,
          accept:b=>{
            const reason=changedDigTarget(b,expectedBlock);
            return reason ? {ok:false,reason} : b.name===target.name && b.stateId===target.stateId
              ? {ok:true} : this.compatibleDigTarget(target,b,op,{requirePick,requireDrops});
          },
        });
        if (!reach.ok) return blockBlocked(reach.reason,this.rawBlock(pos)?.name??null,reach);
        const startAir=this.ownAirSupply(bot);
        const startOx=this.ownOxygenLevel();
        const feet=cell(bot.entity.position), stand={...feet,y:this.terrain().surfaceAt(feet)??feet.y};
        if (op.softYieldSignal?.aborted) {
          return blockBlocked('yielded_to_owner',name);
        }
        let gained=()=>0;
        let uncollected=[];
        try {
          await this.cutBlock(target,pos,op,p=>{
            if(ctx.canDig && !ctx.canDig()) throw error(E.POLICY_DENIED,'Dig safety conditions changed.');
            authorizeCell(p);
          },verifier,{requirePick,requireDrops,expectedBlock,witness:reach.witness,afterBreak:()=>{
            const drops=this.dropNames(name,bot.heldItem),total=()=>[...drops].reduce((n,k)=>n+this.authoritativeCount(k),0),before=total();
            gained=()=>Math.max(0,total()-before);
            if (!ctx.direct && drops.size) {
              if (op.softYieldSignal?.aborted) return undefined;
              return collect
                ? async()=>{
                    if (op.softYieldSignal?.aborted) return;
                    const res=await this.pickup(
                      { origin:xyz(vec(pos).offset(.5,.5,.5)),radius:4.5,items:drops,timeoutMs:3000,waitForSpawnMs:gained()>0 ? 0 : 500 },
                      op
                    );
                    uncollected=res?.remaining ?? [];
                  }
                : ()=>new Promise(resolve=>{
                    const id=setImmediate(resolve);
                    op.signal?.addEventListener?.('abort',()=>{ clearImmediate(id); resolve(); },{ once:true });
                  });
            }
            return undefined;
          }});
          let postBreakVerification=null;
          if (ctx?.isReflex && ctx?.reflexHazard==='drowning') {
            const checkBreathOk=()=>{
              const eye=WorldGeometry.pose(bot.entity);
              const eyePt={ x:eye.feet.x,y:eye.feet.y+eye.eyeHeight,z:eye.feet.z };
              const breathable=this.terrain().breathable(eyePt);
              const curAir=this.ownAirSupply(bot), curOx=this.ownOxygenLevel();
              const airRising=(Number.isFinite(startAir) && Number.isFinite(curAir) && curAir>startAir) ||
                (Number.isFinite(startOx) && Number.isFinite(curOx) && curOx>startOx);
              return Boolean(breathable || airRising);
            };
            let breathRecovered=checkBreathOk();
            if (!breathRecovered) {
              const breathBudget=Math.min(450,Math.max(0,deadline-Date.now()));
              if (breathBudget>0) {
                await this.waitForCondition(op,checkBreathOk,breathBudget,[[bot,'physicsTick'],[bot._client,'entity_metadata']]);
                breathRecovered=checkBreathOk();
              }
            }
            postBreakVerification={
              stages:['block_change_confirmed','eye_breathable_or_oxygen_rising'],
              blockConfirmed:true,
              breathRecovered,
            };
          }
          return withPlayerPos({
            status:'ok',
            pos,
            block:name,
            dug:true,
            obtained:gained(),
            broken:true,
            effects:FX.CONFIRMED,
            ...(uncollected.length ? { uncollected } : {}),
            ...(postBreakVerification ? { postBreakVerification } : {}),
          });
        } catch(err) {
          if (op.signal.aborted) throw preserveOrAnnotateAbort(op.signal,op,err);
          guard();
          if (err.code===E.UNCONFIRMED_EFFECT) {
            return withPlayerPos({status:'unconfirmed',pos,block:name,dug:false,obtained:gained(),broken:false,effects:FX.UNKNOWN,reason:err.details?.reason??err.message});
          }
          if (err.code===E.BAD_ARGUMENT && err.details?.reason==='pickaxe_tier') {
            return blockBlocked('needs_tool',name);
          }
          if (err.details?.dispatch==='notSent') {
            const reason=err.details.reason;
            if (['air','unloaded','target_changed'].includes(reason)) return blockBlocked(reason,err.details.block??null,err.details);
            if (err.code===E.BODY_BUSY && reason) return blockBlocked(reason,name,err.details);
            if (err.code!==E.OUT_OF_REACH) throw err;
            if (attempt || ctx.direct || !autoApproach) return blockBlocked(reason??'out_of_reach',name,err.details);
            exclude.add(key(stand));
            continue;
          }
          throw err;
        }
      }
    },'mc.dig',{x,y,z});
  }

  useInput(bot,pos,{normal,delta}) {
    return sendBlockPlace(bot,{ pos,normal,cursor:delta });
  }
  closeAbandonedPacketWindow(s,bot,windowId) {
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
  }
  closeWindowSafely(s,bot,win) {
    if (!win) return true;
    if (bot?.currentWindow!==win) return false;
    if (typeof win.close!=='function' && typeof bot?.closeWindow!=='function') return false;
    const prev=s ? s.closingWindowId : null;
    const prevTracker=s ? s.closingWindowTracker : null;
    const tracker={ sawWrite:false, failed:false };
    const client=bot?._client;
    const currentWrite=typeof client?.write==='function' ? client.write : null;
    const needsWriteSpy=Boolean(currentWrite && (!s || currentWrite!==s.gatedWrite));
    const spyWrite=needsWriteSpy ? (type,data,...rest)=>{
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
  }
  async withStationInput(block,op,run,isAllowed=()=>true) {
    const {bot,guard,wait}=op,pos=block.position;
    const preflight=witness=>{
      guard();
      if (!isAllowed()) throw notSent(error(E.POLICY_DENIED,'Station use denied by policy.'));
      const live=this.rawBlock(pos);
      const hit=live?.name===block.name && live.stateId===block.stateId && this.workHit('use',pos,bot,{witness});
      if (!hit) throw notSent(error(E.OUT_OF_REACH,'Station is not reachable from the actual stance.'));
      return hit;
    };
    const aim=preflight();
    await wait(dispatchInput(op,()=>bot.lookAt(vec(aim.point),true)));guard();
    preflight(aim);
    // Mineflayer's craft/openFurnace open via activateBlock. Bind that
    // synchronous send to this station, witness and lease for this call only.
    const original=bot.activateBlock;
    const activate=requested=>{
      if (key(requested.position)!==key(pos)) throw notSent(error(E.POLICY_DENIED,'Station changed before opening.'));
      const hit=preflight(aim);return dispatchInput(op,()=>this.useInput(bot,pos,hit));
    };
    bot.activateBlock=activate;
    const restore=()=>{if(bot.activateBlock===activate)bot.activateBlock=original;};
    let work;
    try {work=Promise.resolve(run());}
    catch(err) {restore();throw err;}
    return wait(work.finally(restore));
  }
  craft({ item,count,useTable },ctx) {
    return this.operation(ctx,async op=>{
      const {bot,guard,signal,wait,epoch}=op, s=this.session, ledger=this.ledger;
      const id=bot.registry.itemsByName[item]?.id;
      if (id===undefined) throw wholeNotSent(error(E.BAD_ARGUMENT,'Unknown craft item: '+item));
      const policy=this.navigationPort?.blockPolicy ?? this.blockPolicy;
      const profileName=this.navigationPort?.profile ?? this.profile?.name;
      const canUseTable=pos=>{
        if (!pos) return false;
        const dim=bot.game?.dimension;
        if (this.isProtectedCell?.(pos,dim)) return false;
        return !policy || policy.checkUse({ worldProfile:profileName,dimension:dim,pos,bufferRadius:1 }).allowed;
      };
      let openedHere=null;
      const isOpenTableAt=pos=>{
        const win=bot.currentWindow;
        if (!win || !/crafting/i.test(String(win.type??'')) || ledger.current?.window!==win) return false;
        if (openedHere?.window===win && openedHere.generation===ledger.windowGeneration && samePoint(openedHere.pos,pos)) return true;
        const opened=s.lastOpenedContainer;
        return opened?.block==='crafting_table' && opened.windowId===win.id && opened.epoch===epoch &&
          opened.dimension===bot.game?.dimension && opened.generation===ledger.windowGeneration && samePoint(opened.pos,pos);
      };
      const table=useTable ? (await this.findBlocksAsync({ block:'crafting_table',radius:5,limit:64 },op))
        .map(m=>this.rawBlock(m.pos)).find(b=>b?.name==='crafting_table' && (!ctx.table || ['x','y','z'].every(k=>b.position[k]===ctx.table[k])) &&
          canUseTable(b.position) && (bot.currentWindow ? isOpenTableAt(b.position) : this.workHit('use',b.position,bot))) : null;
      if (useTable && bot.currentWindow && !table) throw notSent(error(E.BODY_BUSY,'No matching crafting table window.'));
      const unconfirmed=(message,dispatch='sent')=>new ContractError(E.UNCONFIRMED_EFFECT,message,{
        details:{effects:FX.UNKNOWN,dispatch,item},
      });
      let repetition=null, batchPin=null;
      const reuseOpenTable=(pin,run)=>{
        // Mineflayer calls activateBlock and registers its window-open waiter
        // synchronously. Give just that waiter the pinned window, not a fake open event.
        const {activateBlock,addListener}=bot;
        const descriptor=Object.getOwnPropertyDescriptor(bot,'addListener');
        let awaiting=false;
        bot.activateBlock=block=>{
          guard();
          if (bot.currentWindow!==pin.window || !samePoint(block.position,table.position)) {
            pin.blocked=true;
            throw notSent(error(E.BODY_BUSY,'Crafting table window changed before reuse.'));
          }
          awaiting=true;
        };
        bot.addListener=function(event,listener) {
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
      const craft=async(recipe,n)=>{
        const runCraft=async(pin,send)=>{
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
            if (pin.blocked) throw notSent(error(E.BODY_BUSY,changed));
          }
        };
        if (!table) {
          if (bot.currentWindow) throw notSent(error(E.BODY_BUSY,'Container window is open during hand craft.'));
          return this.withPinnedWindowClick(this.inventoryWindow(bot.inventory,op),pin=>
            runCraft(pin,()=>wait(dispatchInput(op,()=>bot.craft(recipe,n,null)))));
        }
        return this.withDynamicWindowClick({ allowedType:/crafting/i },op,async pin=>{
          const run=()=>bot.craft(recipe,n,table);
          const allowed=()=>canUseTable(table.position);
          await runCraft(pin,()=>{
            if (!pin.window) return this.withStationInput(table,op,run,allowed);
            if (!isOpenTableAt(table.position) || this.rawBlock(table.position)?.name!=='crafting_table')
              throw notSent(error(E.BODY_BUSY,'Crafting table window is no longer available.'));
            if (!allowed()) throw notSent(error(E.POLICY_DENIED,'Station use denied by policy.'));
            return reuseOpenTable(pin,run);
          });
          if (pin.window && bot.currentWindow===pin.window) openedHere={window:pin.window,generation:pin.generation,pos:table.position};
        });
      };
      const recipes=bot.recipesFor(id,null,1,table ?? null);
      const recipe=recipes.find(r=>(!r.requiresTable || table) &&
        (!ctx.recipe || (r.result.count===ctx.recipe.yield &&
          r.delta.filter(d=>d.count<0).length===Object.keys(ctx.recipe.cost).length &&
          r.delta.filter(d=>d.count<0).every(d=>ctx.recipe.cost[bot.registry.items[d.id].name]===-d.count))) && r.delta.every(d=>
        d.count>=0 || this.ledger.count(bot.registry.items[d.id].name,44)>=-d.count*count));
      if (!recipe) throw wholeNotSent(error(E.BAD_ARGUMENT,'No available recipe with materials for '+count+' repetitions of '+item+'.',
        'Check ingredients and, for a 3x3 recipe, enable a crafting table within four blocks.'));
      if(ledger.inventoryStateStale && bot._syncWindow) {
        await this.syncPlayerInventory(op,()=>!ledger.inventoryStateStale,800);guard();
      }
      if(count>1 && ledger.inventoryStateStale) throw wholeNotSent(error(E.BODY_BUSY,'Craft inventory is not synchronized.'));
      const recipeSpec=recipeInventory(recipe,item,count,bot.registry,ctx.recipe?.returns);
      const capacity=simulateCraft(ledger,recipeSpec,this.data);
      if(!capacity.ok) {
        if(capacity.reason==='inventory_full')throw inventoryFull();
        throw wholeNotSent(new ContractError(E.BAD_ARGUMENT,'Server-backed recipe ingredients are insufficient.',
          {details:{reason:'missing_item',missing:capacity.missing}}));
      }
      const before=this.authoritativeCount(item), expected=recipe.result.count*count;
      const outputKey=itemVariantKey(recipeSpec.item);
      const isOutput=stack=>{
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
        return !(bot.inventory.selectedItem || win?.selectedItem || (win ? ledger.current?.cursor : s.playerCursor));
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
      const onCraftReceipt=p=>{
        if (!repetition || p.epoch!==epoch || !sameCraftWindow()) return;
        const {pin}=repetition;
        const playerReceipt=p.windowId===0 || p.windowId===-2;
        const fromWindow=pin.window && !pin.isPlayer ? p.windowId===pin.windowId || !bot.currentWindow && playerReceipt : playerReceipt;
        if (fromWindow && p.inventory) repetition.output=outputCount()-repetition.before>=recipe.result.count;
        if (ready()) repetition.done.resolve();
      };
      const awaitOutput=async(ms)=>{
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
      const watchWindow=win=>{
        if (!win || typeof win.on!=='function' || typeof win.off!=='function') return;
        let timer=null;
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
        const onNew=ev=>{ if (ev==='updateSlot:0') arm(); };
        const onUpdate=slot=>{ if (slot===0) { clearTimeout(timer); timer=null; } };
        win.on('newListener',onNew); win.on('updateSlot',onUpdate);
        if ((typeof win.listenerCount==='function' ? win.listenerCount('updateSlot:0') : 0)>0) arm();
        cleanups.push(()=>{ clearTimeout(timer); win.off('newListener',onNew); win.off('updateSlot',onUpdate); });
      };
      watchWindow(bot.inventory);
      watchWindow(bot.currentWindow);
      const onOpen=win=>watchWindow(win);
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
      } catch (err) {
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
  }
  async syncWindowOnce(window,{bot,guard,signal},timeoutMs=1500) {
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
    const owned=[];
    const prev=new Map();
    let depth=0;
    for (const m of ['once','on','addListener']) {
      if (typeof bot[m]!=='function') continue;
      prev.set(m,Object.getOwnPropertyDescriptor(bot,m));
      const orig=bot[m];
      bot[m]=function(ev,fn,...rest) {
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
        new Promise(resolve=>{ timer=setTimeout(()=>{ timedOut=true; resolve(); },timeoutMs); }),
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
  }
  async syncEvidence(window,op,timeoutMs=1500) {
    await this.syncWindowOnce(window,op,timeoutMs);
  }
  async waitForCondition(op,checkFn,timeoutMs,events) {
    const { bot,guard,signal }=op;
    if (checkFn()) return true;
    if (timeoutMs<=0) return false;
    await new Promise((resolve,reject)=>{
      let timer;
      const done=()=>{ cleanup(); resolve(); };
      const onAbort=()=>{ cleanup(); reject(abortReason(signal)); };
      const evaluate=()=>{ if (signal.aborted) onAbort(); else if (checkFn()) done(); };
      const unsubs=[];
      const listen=(emitter,ev)=>{
        if (!emitter || typeof emitter.on!=='function' || typeof emitter.off!=='function') return;
        emitter.on(ev,evaluate);
        unsubs.push(()=>emitter.off(ev,evaluate));
      };
      const cleanup=()=>{
        clearTimeout(timer);
        signal.removeEventListener('abort',onAbort);
        for (const off of unsubs) off();
      };
      for (const [emitter,ev] of events) listen(emitter,ev);
      signal.addEventListener('abort',onAbort,{ once:true });
      timer=setTimeout(done,timeoutMs);
      if (signal.aborted) onAbort();
    });
    guard();
    return checkFn();
  }
  async syncPlayerInventory(op,ready=null,timeoutMs=1500) {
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
  }
  isProtectedCell(pos,dimension) {
    const c=cell(pos);
    if (this.blockPolicy?.isProtected?.({ worldProfile:this.profile.name,dimension,pos:c })) return true;
    const portPolicy=this.navigationPort?.blockPolicy;
    const portProfile=this.navigationPort?.profile ?? this.profile.name;
    return Boolean(portPolicy?.isProtected?.({ worldProfile:portProfile,dimension,pos:c }));
  }
  findRecipes({ name,limit=16,useTable=true }={}) {
    const bot=this.session?.bot;
    if (!bot?.recipesFor || !bot?.registry) return [];
    const table=useTable
      ? (this.findBlocks({ block:'crafting_table',radius:5,limit:8 }).map(m=>this.rawBlock(m.pos)).find(b=>b?.name==='crafting_table') ?? null)
      : null;
    const summarize=(itemName,recipe)=>{
      const ingredients={};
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
      : Object.entries(bot.registry.itemsByName ?? {}).map(([k,v])=>[k,v?.id]);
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
  async _equipWithinOp(op,{ item,slot,destination,itemRef }) {
    const { bot,guard,signal,wait }=op;
    const ledger=this.ledger;
    const normDest=destination==='offhand' ? 'off-hand' : destination==='chest' ? 'torso' : destination;
    if (ledger.inventoryStateStale && bot._syncWindow) {
      await this.syncPlayerInventory({ bot,guard,signal },null,400);
    }
    let resolvedSlot=slot;
    let resolvedItem=item;
    if (itemRef) {
      resolvedSlot=resolvedSlot ?? itemRef.slot;
      resolvedItem=resolvedItem ?? itemRef.itemId;
      const liveForRef=ledger.item(itemRef.slot) ?? bot.inventory?.slots?.[itemRef.slot] ?? null;
      const refCheck=verifyItemRef(itemRef,liveForRef,{
        epoch:this.epoch,
        containerRev:ledger.seq,
        windowId:0,
        slot:resolvedSlot,
        registryData:this.data,
      });
      if (!refCheck.ok) {
        return { status:'blocked',item:resolvedItem ?? null,destination:normDest ?? 'hand',equipped:false,effects:FX.CONFIRMED,dispatch:'notSent',reason:refCheck.reason };
      }
    }
    const slotItem=resolvedSlot!=null ? (ledger.item(resolvedSlot) ?? bot.inventory?.slots?.[resolvedSlot] ?? null) : null;
    if (resolvedSlot!=null && !slotItem) {
      const fallbackDest=normDest ?? 'hand';
      return { status:'blocked',item:resolvedItem ?? null,destination:fallbackDest,equipped:false,effects:FX.CONFIRMED,dispatch:'notSent',reason:'missing_item' };
    }
    if (resolvedSlot!=null && resolvedItem!=null && slotItem.name!==resolvedItem) {
      const fallbackDest=normDest ?? 'hand';
      return { status:'blocked',item:resolvedItem,destination:fallbackDest,equipped:false,effects:FX.CONFIRMED,dispatch:'notSent',reason:'missing_item' };
    }
    const requestedVariant=slotItem ? itemVariantKey(slotItem) : null;
    const targetName=resolvedItem ?? slotItem.name;
    const inferDest=name=>{
      if (/_helmet$/.test(name)) return 'head';
      if (/_chestplate$/.test(name)) return 'torso';
      if (/_leggings$/.test(name)) return 'legs';
      if (/_boots$/.test(name)) return 'feet';
      if (name==='shield') return 'off-hand';
      return 'hand';
    };
    const dest=normDest ?? inferDest(targetName);
    const target=()=>dest==='hand' ? handSlot(bot) : equipmentSlots[dest];
    const generation=ledger.windowGeneration, startSeq=target()>=5 && target()<=8 ? ledger.armorSeq : ledger.seq;
    const ok={ status:'ok',item:targetName,destination:dest,equipped:true,effects:FX.CONFIRMED };
    if (resolvedSlot==null && ledger.item(target())?.name===targetName) return ok;
    if (resolvedSlot!=null && target()===resolvedSlot && ledger.item(resolvedSlot) && itemVariantKey(ledger.item(resolvedSlot))===requestedVariant) return ok;

    let found=null;
    if (resolvedSlot!=null) {
      const authSlot=ledger.item(resolvedSlot), botSlot=bot.inventory?.slots?.[resolvedSlot];
      found=(authSlot && botSlot && itemVariantKey(authSlot)===itemVariantKey(botSlot)) ? botSlot : (botSlot ?? authSlot);
    } else {
      const candidates=bot.inventory.slots.slice(5,46).filter(i=>i?.name===targetName && i.slot!==target());
      const auth=candidates.filter(i=>ledger.item(i.slot)?.name===targetName);
      const pool=auth.length ? auth : candidates;
      const isHotbar=i=>i.slot>=36 && i.slot<=44;
      found=(dest==='hand' ? pool.find(isHotbar) : null) ?? pool[0];
    }
    const source=found?.slot ?? resolvedSlot, before=source!=null ? ledger.item(source) : null;
    const needsMove=Boolean(found && !(dest==='hand' && source>=36 && source<=44));
    if (needsMove) {
      if (bot.currentWindow) {
        return { status:'blocked',item:targetName,destination:dest,equipped:false,effects:FX.CONFIRMED,dispatch:'notSent',reason:'window_busy' };
      }
      const blockedRes=await this.withPinnedWindowClick(this.inventoryWindow(bot.inventory,op),async pin=>{
        try {
          if (dest==='hand' && source>=9 && source<=35 && typeof bot.clickWindow==='function') {
            await this._atomicHandSwap(bot,source,op);
          } else {
            await wait(dispatchInput(op,()=>bot.equip(found,dest)));
          }
          op._mutated=true;
        } catch (err) {
          guard();
          if (pin.blocked) return { status:'blocked',item:targetName,destination:dest,equipped:false,effects:FX.CONFIRMED,dispatch:'notSent',reason:'window_busy' };
          throw err;
        }
        guard();
        if (pin.blocked) return { status:'blocked',item:targetName,destination:dest,equipped:false,effects:FX.CONFIRMED,dispatch:'notSent',reason:'window_busy' };
        return null;
      });
      if (blockedRes) return blockedRes;
    } else if (found) {
      await wait(dispatchInput(op,()=>bot.equip(found,dest)));
      op._mutated=true;
      guard();
    } else if (bot.inventory.slots[target()]?.name!==targetName && !ledger.count(targetName) &&
        ![...ledger.armorSlots.values()].some(i=>i.name===targetName)) {
      return { status:'blocked',item:targetName,destination:dest,equipped:false,effects:FX.CONFIRMED,dispatch:'notSent',reason:'missing_item' };
    }

    const verified=()=>{
      const dst=target(), equipped=ledger.item(dst);
      if (ledger.windowGeneration!==generation || equipped?.name!==targetName) return false;
      if (requestedVariant && itemVariantKey(equipped)!==requestedVariant) return false;
      if (!found || (dest==='hand' && dst===source)) return true;
      const after=ledger.item(source);
      return before?.name===targetName && equipped.seq>startSeq &&
        (!after || after.name!==targetName || after.count<before.count || itemVariantKey(after)!==itemVariantKey(before));
    };
    if (!verified() && bot._syncWindow && ledger.windowGeneration===generation) {
      await this.syncPlayerInventory({ bot,guard,signal },()=>ledger.windowGeneration!==generation || verified(),400);
    }
    return verified() ? ok : { status:'unknown',item:targetName,destination:dest,equipped:false,effects:FX.UNKNOWN,reason:'unconfirmed_equip' };
  }
  equipItem({ item,slot,destination,itemRef },ctx) {
    return this.operation(ctx,async op=>{
      op._trackMutationOnly=true;
      return this._equipWithinOp(op,{ item,slot,destination,itemRef });
    });
  }
  async executePrepSteps(op,prep,{ defaultEntity=null }={}) {
    if (!Array.isArray(prep) || !prep.length) return { ok:true,mutated:false,completed:[] };
    const { bot,guard }=op;
    const session=this.session;
    let mutated=false;
    const completed=[];
    for (let idx=0; idx<prep.length; idx++) {
      guard();
      const step=prep[idx];
      if (step.op==='equip' || step.op==='offhand') {
        const dest=step.op==='offhand' ? 'off-hand' : (step.destination ?? 'hand');
        const eq=await this._equipWithinOp(op,{ item:step.item,slot:step.slot,itemRef:step.itemRef,destination:dest });
        if (eq.dispatch!=='notSent' && eq.status!=='blocked') mutated=true;
        if (eq.status!=='ok' || eq.equipped!==true) {
          return {
            ok:false,
            status:eq.status==='unknown' ? 'unconfirmed' : 'blocked',
            reason:eq.reason ?? 'prep_equip_failed',
            prepFailedStep:idx,
            effects:eq.effects===FX.UNKNOWN ? FX.UNKNOWN : (mutated ? FX.PARTIAL : FX.CONFIRMED),
            dispatch:mutated || eq.dispatch==='sent' ? 'sent' : 'notSent',
            completed,
          };
        }
        completed.push({ op:step.op,destination:dest,item:eq.item });
        continue;
      }
      if (step.op==='shield') {
        const wantActive=step.active!==false;
        if (wantActive) {
          const offName=this.ledger.item(equipmentSlots['off-hand'])?.name ?? bot.inventory?.slots?.[equipmentSlots['off-hand']]?.name ?? null;
          const handName=this.ledger.item(handSlot(bot))?.name ?? bot.heldItem?.name ?? null;
          const offhand=offName==='shield';
          if (!offhand && handName!=='shield') {
            return {
              ok:false,status:'blocked',reason:'missing_shield',prepFailedStep:idx,
              effects:mutated ? FX.PARTIAL : FX.CONFIRMED,dispatch:mutated ? 'sent' : 'notSent',completed,
            };
          }
          const ok=await dispatchInput(op,()=>bot.activateItem?.(offhand));
          if (ok===false) {
            return {
              ok:false,status:'blocked',reason:'prep_shield_failed',prepFailedStep:idx,
              effects:mutated ? FX.PARTIAL : FX.CONFIRMED,dispatch:mutated ? 'sent' : 'notSent',completed,
            };
          }
          if (session) { session.shieldRaised=true; session.shieldRaisedAt=Date.now(); }
          mutated=true; op._mutated=true;
          completed.push({ op:'shield',active:true,offhand });
        } else {
          bot.deactivateItem?.();
          if (session) { session.shieldRaised=false; session.shieldRaisedAt=null; }
          completed.push({ op:'shield',active:false });
        }
        continue;
      }
      if (step.op==='aim') {
        let pt=null;
        if (step.point) pt=vec(step.point);
        else if (step.pos) pt=vec({ x:step.pos.x+0.5,y:step.pos.y+0.5,z:step.pos.z+0.5 });
        else if (step.entityId!=null) {
          const ent=bot.entities?.[step.entityId];
          if (ent?.position) pt=vec(ent.position).offset(0,(ent.height ?? 1.6)*0.65,0);
        } else if (defaultEntity?.position) {
          pt=vec(defaultEntity.position).offset(0,(defaultEntity.height ?? 1.6)*0.65,0);
        }
        if (!pt) {
          return {
            ok:false,status:'blocked',reason:'prep_aim_target_missing',prepFailedStep:idx,
            effects:mutated ? FX.PARTIAL : FX.CONFIRMED,dispatch:mutated ? 'sent' : 'notSent',completed,
          };
        }
        const [yaw,pitch]=lookAngles(bot.entity,pt);
        await op.wait(dispatchInput(op,()=>bot.look(yaw,pitch,true)));
        const yawDiff=Math.abs(Math.atan2(Math.sin(yaw-(bot.entity.yaw ?? yaw)),Math.cos(yaw-(bot.entity.yaw ?? yaw))));
        const pitchDiff=Math.abs(pitch-(bot.entity.pitch ?? pitch));
        if (yawDiff>0.25 || pitchDiff>0.25) {
          return {
            ok:false,status:'blocked',reason:'prep_aim_unconfirmed',prepFailedStep:idx,
            effects:mutated ? FX.PARTIAL : FX.CONFIRMED,dispatch:'sent',completed,
          };
        }
        mutated=true; op._mutated=true;
        completed.push({ op:'aim',yaw,pitch });
      }
    }
    return { ok:true,mutated,completed };
  }
  attackEntity(opts={},ctx={}) {
    return this.operation(ctx,async op=>{
      op._trackMutationOnly=true;
      return runCombatEncounter(this,{
        ...op,
        stopGeneration:ctx.stopGeneration ?? this.stopGeneration,
      },{
        ...opts,
        leash:opts.leash ?? ctx?.leash,
        reflexTargetId:op.isReflex ? ctx?.targetId : undefined,
      });
    });
  }
  _releaseActiveHold(session,bot,activeHold=this._activeHold,hadShield=Boolean(session?.shieldRaised)) {
    if (this._activeHold===activeHold) this._activeHold=null;
    if (session) session.shieldRaised=false;
    if ((activeHold?.isBow || (bot?.usingHeldItem && !hadShield && bot?.heldItem?.name==='bow')) && bot) {
      if (!cancelHeldUse(bot,{isBow:true,currentQuickBarSlot:activeHold?.quickBarSlot??bot.quickBarSlot})) return false;
    } else if (activeHold?.release) {
      return activeHold.release()!==false;
    } else if (activeHold || hadShield || bot?.usingHeldItem) {
      bot?.deactivateItem?.();
    }
    return true;
  }
  _releaseControlKeysOnly(bot) {
    const keys=[...this._activeControlKeys];
    this._activeControlKeys.clear();
    for (const keyName of keys) bot?.setControlState?.(keyName,false);
    if (bot?.jumpQueued) bot.jumpQueued=false; // clearControlStates leaves this one-tick input latched
  }
  releaseControlKeys({ abortDig=false }={}) {
    const session=this.session, bot=session?.bot;
    this._releaseControlKeysOnly(bot);
    if (abortDig && bot?.targetDigBlock) bot.stopDigging?.();
    const holdOk=this._releaseActiveHold(session,bot);
    return Boolean(holdOk && !bot?.targetDigBlock && !(session?.playerCursor || bot?.inventory?.selectedItem || bot?.currentWindow?.selectedItem));
  }
  async stopControls() {
    const controller=this.controls, session=this.session, bot=session?.bot;
    const activeHold=this._activeHold;
    this._activeHold=null;
    const hadShield=Boolean(session?.shieldRaised);
    if (session) {
      this._cancelSmoothGaze(session);
      session.shieldRaised=false;
      session.writeGeneration++;
      session.activeWrite=null;
    }
    session?.fallWater?.interrupt('controls_stopped');
    controller.abort(interrupted());
    let timer, stoppedHoldOnce=false;
    try {
      const stops=[
        ()=>this.prepared?.release(),
        ()=>bot?.stopDigging?.(),
        ()=>this._releaseControlKeysOnly(bot),
        ()=>bot?.clearControlStates?.(),
        ()=>{
          if (!stoppedHoldOnce) {
            stoppedHoldOnce=true;
            if (!this._releaseActiveHold(session,bot,activeHold,hadShield)) return false;
          }
          const winClosed=this.closeWindowSafely(session,bot,bot?.currentWindow);
          if (winClosed===false) return false;
        },
      ];
      const commands=stops.map(async stop=>stop());
      if (bot?.jumpQueued) bot.jumpQueued=false; // clearControlStates leaves this one-tick input latched
      const quiet=Promise.all([Promise.all(commands),Promise.allSettled([...this.pending])])
        .then(([results])=>!results.includes(false) && !bot?.targetDigBlock && !bot?.currentWindow && !(session?.playerCursor || bot?.inventory?.selectedItem || bot?.currentWindow?.selectedItem));
      return await Promise.race([quiet,new Promise(resolve=>{ timer=setTimeout(()=>resolve(false),1500); })]);
    } catch { return false; }
    finally {
      clearTimeout(timer);
      if (this.controls===controller) this.controls=new AbortController();
    }
  }
  recordReflexOutcome(entry={}) {
    const meta=this.reflexContext(entry.id,entry.args,{...entry,reflexHazard:entry.hazard});
    const reason=entry.reason??entry.result?.reason??entry.error?.details?.reason;
    const entryPos=entry.pos??meta?.pos??this.session?.bot?.entity?.position??null;
    const localSectionRev=entry.localSectionRev??meta?.localSectionRev??(entryPos ? this.worldQuery?.localSectionRev?.(entryPos,1) : null)??this.worldQuery?.sectionRev??0;
    return this.autonomy.recordReflexOutcome({
      ...meta,
      ...entry,
      reason,
      targetId:entry.targetId ?? meta?.targetId ?? entry.args?.entityId ?? null,
      dropPos:entry.dropPos ?? meta?.dropPos ?? null,
      ...((entry.ruleId??meta?.ruleId)==='idle_pickup' && meta?.dropPos && this.session?.bot?.entity?.position && {
        dropApproach:dropApproachKey(this.terrain(),this.bot.entity.position,meta.dropPos),
      }),
      emptySlots:entry.emptySlots ?? meta?.emptySlots ?? this.session?.bot?.inventory?.emptySlotCount?.() ?? null,
      epoch:entry.epoch??this.epoch,
      stopGeneration:entry.stopGeneration??this.stopGeneration,
      now:entry.now??entry.at??Date.now(),
      pos:entryPos,
      localSectionRev,
      sectionRev:entry.sectionRev??meta?.sectionRev??this.worldQuery.sectionRev??0,
    });
  }

  v5Use(args,ctx) { return executeUse(this,args,ctx); }
  v5Window(args,ctx) { return executeWindow(this,args,ctx); }
  v5InspectWindow() { return inspectWindow(this); }
  v5Look(args,ctx) { return executeLook(this,args,ctx); }
  v5Control(args,ctx) { return executeControl(this,args,ctx); }
  v5Wait(args,ctx) { return executeWait(this,args,ctx); }
  v5Drop(args,ctx) { return executeDrop(this,args,ctx); }
}
