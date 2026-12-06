import { EventEmitter } from 'node:events';
import mineflayer from 'mineflayer';
import minecraftData from 'minecraft-data';
import {
  ContractError,
  ERROR_CODES as E,
  EFFECT_CERTAINTY as FX,
  TARGET_MC_VERSION,
  TAMEABLE_COMPANION_MOBS,
  TAMEABLE_MOUNT_MOBS,
  getArrowPierceLevel,
  getBeeAngerTime,
  getEntityHealth,
  getEntityOwnerUuid,
  getVillagerData,
  getWolfAngerTime,
  isEntityBaby,
  isEntityMobAggressiveFlag,
  isEntitySaddled,
  isEntityTamed,
  isGhastCharging,
} from '../contracts/index.js';
import { PlacementVerifier } from './placement-verifier.js';
import { ActionTxnManager, deriveOperationContext } from './action-txn.js';
import { cancelHeldUse, sendArmSwing, sendBlockPlace } from './protocol/input-763.js';
import { createDig763Plugin } from './protocol/dig-763.js';
import { createPickupController, dropApproachKey } from './inventory/pickup.js';
import { journeyHints } from './world/tactical-context.js';
import { executeUse } from './v5/use-executor.js';
import { executeWindow, inspectWindow } from './v5/window-executor.js';
import { executeControl, executeDrop, executeLook, executeWait } from './v5/control-executor.js';
import { scanAround } from './scan-around.js';
import { BlockWritePolicy } from '../policy/block-write-policy.js';
import { OwnerRegistry } from '../policy/owner-registry.js';
import { Goals, Locomotion, NavigationEngine, TerrainView, TripMemory, WorldGeometry, createGuardedPhysicsPlugin, verifyNavigationStep } from './navigation/index.js';
import { SubchunkCache, distance, key } from './navigation/terrain.js';
import { scoreThreat } from './policies.js';
import { ANCHOR_KINDS, AutonomyStack, StopLatch, AUTONOMY_TIERS as T, snapshotActiveReflex } from './autonomy-stack.js';
import { MineflayerFallWater } from './reflex/mineflayer-fall-water.js';
import { runCombatEncounter } from './combat/encounter.js';
import { isHostileEntity, isPlayerEntity } from '../policy/entity-policy.js';
import { DamageWindowTracker, WorldQuery, buildToolSnapshot } from './world-query/index.js';
import { PlayerSlots, equipmentSlots, extractItemEnchants, handSlot, readAuthoritativeItems, safeDroppedItem } from './inventory/player-slots.js';
import { OFFHAND_SLOT } from './inventory/capacity.js';
import { makeItemRef } from './inventory/item-ref.js';
import { ContainerMemory } from './inventory/container-memory.js';
import { resolveBlockDropNames } from './world/work-quote.js';
import {
  abortable,
  abortReason,
  check,
  computeLoadedChunkRadius,
  damageKinds,
  dayPhaseFromTime,
  dispatchInput,
  error,
  interrupted,
  isDriverProtectedCell,
  lookAngles,
  normalize,
  preserveOrAnnotateAbort,
  vec,
  viewCosine,
  waitForDriverCondition,
  xyz,
} from './world/driver-helpers.js';
import { BotEventBridge } from './protocol/bot-event-bridge.js';
import { DriverReflexObserver } from './reflex/driver-reflex-observer.js';
import { runSelectedVitalExit } from './reflex/vital-exit-runner.js';
import { WindowTransport } from './inventory/window-transport.js';
import { executeMove } from './v5/move-executor.js';
import { EquipExecutor } from './v5/equip-executor.js';
import { DigAndPlaceDriver } from './v5/dig-and-place-driver.js';
import { CraftExecutor } from './v5/craft-executor.js';
import type { DriverSession, DriverTelemetryData, MineflayerDriverHost, Vec3Like } from './driver-types.js';

export type { DriverSession, DriverTelemetryData, MineflayerDriverHost };

export function computeEffectiveSkyLight(rawSkyLight: any, timeOfDay: any, weather: any, dimension: any) {
  if (!Number.isFinite(rawSkyLight)) return null;
  const dim = typeof dimension === 'string' ? dimension.replace(/^minecraft:/, '') : 'overworld';
  if (dim && dim !== 'overworld' && dim !== 'overworld_caves') return 0;
  let darken = 0;
  if (Number.isFinite(timeOfDay)) {
    const t = ((Math.floor(timeOfDay) % 24000) + 24000) % 24000;
    if (t >= 13670 && t <= 22330) darken = 11;
    else if (t > 12000 && t < 13670) darken = Math.round(((t - 12000) / 1670) * 11);
    else if (t > 22330) darken = Math.round(((24000 - t) / 1670) * 11);
  }
  if (weather === 'thunder') darken += 2;
  else if (weather === 'rain') darken += 1;
  return Math.max(0, Math.min(15, Math.floor(rawSkyLight) - darken));
}

export function extractEntityMetaFields(e: any) {
  if (!e || typeof e !== 'object') return {};
  const name = typeof e.name === 'string' ? e.name.replace(/^minecraft:/, '') : '';
  const out: Record<string, any> = {};
  if (isEntityBaby(e)) {
    out.isBaby = true;
  }
  if (isGhastCharging(e)) {
    out.ghastCharging = true;
  }
  if (isEntityMobAggressiveFlag(e) || getWolfAngerTime(e) > 0 || getBeeAngerTime(e) > 0) {
    out.aggressive = true;
  }
  const offhandName = e.equipment?.[1]?.name ?? null;
  if (offhandName) out.offhand = offhandName;
  if (TAMEABLE_COMPANION_MOBS.has(name)) {
    if (isEntityTamed(e)) out.tamed = true;
    const ownerUUID = getEntityOwnerUuid(e);
    if (ownerUUID) out.ownerUUID = ownerUUID;
  } else if (TAMEABLE_MOUNT_MOBS.has(name)) {
    if (isEntityTamed(e)) out.tamed = true;
    if (isEntitySaddled(e)) out.saddled = true;
    const ownerUUID = getEntityOwnerUuid(e);
    if (ownerUUID) out.ownerUUID = ownerUUID;
  } else if ((name === 'pig' || name === 'strider') && isEntitySaddled(e)) {
    out.saddled = true;
  }
  if (name === 'arrow' || name === 'spectral_arrow') {
    const pl = getArrowPierceLevel(e);
    if (pl > 0) out.pierceLevel = pl;
  } else if (Array.isArray(e.equipment)) {
    for (const eq of [e.equipment[0], e.equipment[1]]) {
      if (eq?.name === 'crossbow') {
        const ench = Array.isArray(eq.enchants) && eq.enchants.length > 0 ? eq.enchants : extractItemEnchants(eq.nbt ?? null, null);
        const pierce = ench.find((x: any) => String(x?.name ?? '').replace(/^minecraft:/, '') === 'piercing');
        if (pierce && Number(pierce.lvl ?? pierce.level ?? 0) > 0) {
          out.pierceLevel = Math.floor(Number(pierce.lvl ?? pierce.level));
          break;
        }
      }
    }
  }
  const vData = getVillagerData(e);
  if (vData) {
    const prof = vData.villagerProfession ?? vData.profession;
    const lvl = vData.level;
    if (prof !== undefined) out.villagerProfession = prof;
    if (Number.isFinite(lvl)) out.villagerLevel = Number(lvl);
  }
  return out;
}

export function createMineflayerDriver(profileConfig: any, options: Record<string, any> = {}) {
  return new MineflayerDriver(profileConfig,options);
}

export class MineflayerDriver extends EventEmitter implements MineflayerDriverHost {
  declare profile: any;
  declare resolveEndpoint: any;
  declare createBotImpl: any;
  declare loadPathfinder: any;
  declare tryAcquireFallWaterLease: any;
  declare getFallWaterTimingEnvelope: any;
  declare plugins: any;
  declare usesNavigationEngine: boolean;
  declare blockPolicy: BlockWritePolicy;
  declare data: any;
  declare ledger: PlayerSlots;
  declare verifier: PlacementVerifier;
  declare actionTxn: ActionTxnManager;
  declare _activeHold: any;
  declare _activeControlKeys: Set<string>;
  declare controls: AbortController;
  declare pending: Set<Promise<any>>;
  declare autoDefend: boolean;
  declare combatStepEvaluator: any;
  declare stopLatch: StopLatch;
  declare ownerRegistry: OwnerRegistry;
  declare _sharedAutonomyBound: boolean;
  declare _appliedStopGen: number;
  declare _hostArbiter: any;
  declare _isForegroundActive: any;
  declare _fallWaterReflexEnabled: boolean;
  declare autonomy: AutonomyStack;
  declare containerMemory: ContainerMemory;
  declare isNavBlocked: (k: any, opts?: Record<string, any>) => boolean;
  declare isWriteFenced: (k: any, opts?: Record<string, any>) => boolean;
  declare isCellUncertain: (k: any, opts?: Record<string, any>) => boolean;
  declare pickupController: any;
  declare worldQuery: WorldQuery;
  declare _inGenericPlaceDepth: number;
  declare _wrappedGenericPlaceBots: WeakSet<object>;
  declare telemetryData: DriverTelemetryData;
  declare session: DriverSession | null;
  declare epoch: any;
  declare prepared: any;
  declare _lastEmittedReadiness: any;
  declare navigationPort: any;
  declare rawView: any;
  declare placementView: any;
  declare view: any;
  readonly _sharedSubchunkCache: SubchunkCache;
  readonly windowTransport: WindowTransport;
  readonly reflexObserver: DriverReflexObserver;
  readonly equipExecutor: EquipExecutor;
  readonly digAndPlace: DigAndPlaceDriver;
  readonly craftExecutor: CraftExecutor;
  readonly eventBridge: BotEventBridge;

  constructor(profile: any,{ resolveEndpoint, createBotImpl=mineflayer.createBot, digConfirmTimeoutMs, plugins, blockPolicy, loadPathfinder, tryAcquireFallWaterLease, getFallWaterTimingEnvelope }: Record<string, any> = {}) {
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
      getAuthoritativeCount:(name: any)=>this.authoritativeCount(name),
      getSlotSnapshot:()=>this.ledger.snapshotSlots({ includeCrafting:false,includeArmor:false }),
      runNavigation:(goal: any,navOpts: any,op: any)=>this.runNavigation(goal,navOpts,op),
      waitForCondition:(op: any,pred: any,ms: any,events: any)=>this.waitForCondition(op,pred,ms,events),
    });
    this.worldQuery=new WorldQuery({
      getBot:()=>this.session?.bot ?? null,
      mcData:this.data,
      rawBlock:(pos: any)=>this.session?.bot ? this.rawBlock(pos) : null,
      isCellUncertain:(k: any)=>this.isNavBlockedCell(k),
      getEpoch:()=>this.epoch,
      getDimension:()=>this.session?.bot?.game?.dimension ?? this.session?.dimension ?? 'overworld',
    });
    this._inGenericPlaceDepth=0;
    this._wrappedGenericPlaceBots=new WeakSet();
    this.telemetryData={ lastTickAt:null, tickDeltas:[], blockPackets:0, inventoryPackets:0, lastWorldTime:null, serverTpsSamples:[] };
    this._sharedSubchunkCache=new SubchunkCache(512);
    this.windowTransport=new WindowTransport(this);
    this.reflexObserver=new DriverReflexObserver(this);
    this.equipExecutor=new EquipExecutor(this,this.windowTransport);
    this.digAndPlace=new DigAndPlaceDriver(this,this.equipExecutor,this.reflexObserver);
    this.craftExecutor=new CraftExecutor(this,this.windowTransport);
    this.eventBridge=new BotEventBridge(this,this.windowTransport,this.reflexObserver);
  }

  _wrapBotGenericPlace(bot: any) {
    if (!bot || typeof bot._genericPlace!=='function' || this._wrappedGenericPlaceBots.has(bot)) return;
    const rawPlace=bot._genericPlace.bind(bot);
    const wrappedPlace=(...args: any[])=>{
      this._inGenericPlaceDepth++;
      try { return rawPlace(...args); }
      finally { this._inGenericPlaceDepth--; }
    };
    bot._genericPlace=wrappedPlace;
    this._wrappedGenericPlaceBots.add(bot);
    const s=this.session;
    if (s && s.bot===bot && Array.isArray(s.removers)) {
      s.removers.push(()=>{
        if (bot._genericPlace===wrappedPlace) bot._genericPlace=rawPlace;
        this._wrappedGenericPlaceBots.delete(bot);
      });
    }
  }

  _hasPendingDoorOrPrepared(k: any,{ includePrepared=true,ignorePreparedPacket=null }={}) {
    const ignoreOwnPrepared=ignorePreparedPacket!=null && this.prepared?.packet===ignorePreparedPacket;
    const prep=(includePrepared && !ignoreOwnPrepared) ? this.prepared : null, prepPos=prep?.packet?.pos ?? prep?.pos;
    const mem=this.session?.navigationMemory;
    const dim=this.session?.bot?.game?.dimension ?? this.session?.dimension ?? 'overworld';
    return Boolean(
      (mem?.pendingDoors?.has(k) && (mem.epoch==null || mem.epoch===this.epoch) && (!mem.dimension || mem.dimension===dim)) ||
      ((prep?.cells?.some((p: any)=>key(p)===k) || prepPos && key(prepPos)===k) &&
        (prep?.packet?.epoch==null || prep.packet.epoch===this.epoch))
    );
  }

  hasActiveNavFences({ includePrepared=true,ignorePreparedPacket=null }={}): boolean {
    if (typeof this.verifier?.hasActiveNavFences==='function') {
      if (this.verifier.hasActiveNavFences()) return true;
    } else if (typeof this.verifier?.isGeometryUncertain==='function' || (this.verifier?.uncertainCells?.size ?? 0)>0) {
      return true;
    }
    const mem=this.session?.navigationMemory;
    if (mem?.pendingDoors?.size) return true;
    if (includePrepared && this.prepared) {
      const ignoreOwnPrepared=ignorePreparedPacket!=null && this.prepared?.packet===ignorePreparedPacket;
      if (!ignoreOwnPrepared) return true;
    }
    return false;
  }

  isNavBlockedCell(k: any,opts={}) {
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

  isWriteFencedCell(k: any,opts={}) {
    return Boolean(
      this.verifier?.isWriteLocked?.(k) ||
      this.isNavBlockedCell(k,opts)
    );
  }

  _createGeometrySetFacade() {
    const driver=this;
    const manualKeys=new Set<string>();
    return {
      _manualKeys:manualKeys,
      add(k: any) {
        manualKeys.add(k);
        driver.verifier?.markGeometryUncertain?.(k,{ epoch:driver.epoch,ttlMs:Infinity });
        return this;
      },
      has(k: any) {
        return Boolean(driver.verifier?.isGeometryUncertain?.(k));
      },
      delete(k: any) {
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
      purgeColumn(cx: any,cz: any) {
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
  async connect(epoch: any) {
    if (this.session) throw error(E.BODY_BUSY,'Driver already connected.');
    if (this.profile.version !== TARGET_MC_VERSION) throw error(E.VERSION_MISMATCH,'This driver requires Java 1.20.1.');
    this.telemetryData={ lastTickAt:null, tickDeltas:[], blockPackets:0, inventoryPackets:0, lastWorldTime:null, serverTpsSamples:[] };
    this.worldQuery.clear();
    this._sharedSubchunkCache.clear();
    this.setEpoch(epoch);
    const s=this.session=this.eventBridge.resetSessionState({
      controller:new AbortController(),bot:null,removers:[],warnings:new Map(),navigationMemory:new TripMemory(),
      damageKinds:damageKinds(this.data.loginPacket?.dimensionCodec),damageTracker:new DamageWindowTracker(),
    },'connect');
    s.ultrawarm=null;
    s.dimensionMeta=null;
    s.dimensionTypes=new Map();
    s.fallWater=new MineflayerFallWater(this,s);
    const { signal }=s.controller;
    try {
      const { host,port,auth,version,username }=this.profile;
      if (!this.resolveEndpoint && !Number.isInteger(port)) throw error(E.BAD_ARGUMENT,'LAN profile requires an endpoint resolver.');
      const endpoint: any = this.resolveEndpoint ? await abortable(this.resolveEndpoint(this.profile,{ signal }),signal) : { host,port };
      check(signal);
      const opts: Record<string, any> = {host:endpoint.host,port:endpoint.port,auth,version,username,hideErrors:true};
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
        const setAuthTimer=(ms: any)=>{
          if (s.authTimer) clearTimeout(s.authTimer);
          s.authTimer=setTimeout(()=>{
            if (this.session===s && s.authPending && !s.ended) {
              s.ended=true;
              s.gate?.reject(error(E.AUTH_FAILED,'Microsoft sign-in timed out.'));
            }
          },ms);
          s.authTimer.unref?.();
        };
        setAuthTimer(300000);
        opts.onMsaCode=(data: any)=>{
          if (this.session!==s || s.ended) return;
          if (Number.isFinite(data?.expires_in) && data.expires_in>0) setAuthTimer(data.expires_in*1000);
          this.emit('auth',{ epoch:this.epoch,state:'microsoft_device_code',...(data&&typeof data==='object'?data:{}) });
        };
        this.emit('auth',{ epoch:this.epoch,state:'pending',auth:'microsoft' });
      }
      const bot=s.bot=this.createBotImpl(opts);
      this.eventBridge.bind(s,bot);
      if (!s.authPending) this.armSpawn(s);
      this.loadPathfinder?.(bot);
    } catch (err) {
      if (this.session===s) await this.disconnect();
      throw err;
    }
  }

  armSpawn(s: any) {
    const gate=s.gate ?? (s.gate=Promise.withResolvers());
    if (gate.armed) return;
    gate.armed=true;
    gate.promise.catch(()=>{}); // A kick can precede the first waitForSpawn call.
    const timeout=setTimeout(()=>gate.reject(error(E.TIMEOUT,'Timed out waiting for spawn, inventory and loaded feet.')),15000);
    const poll=setInterval(()=>this.checkSpawn(s),50);
    gate.promise.finally(()=>{ clearInterval(poll); clearTimeout(timeout); }).catch(()=>{});
  }
  checkSpawn(s: any) {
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
    this._ensureQuickBarSynced(s, bot);
    gate.done=true; gate.resolve();
    this._emitReadinessIfChanged();
  }
  _ensureQuickBarSynced(s: any, bot: any, op=null) {
    if (!s || s.ended || s.quickBarSynced!==false) return;
    const hb=Number.isInteger(bot?.quickBarSlot) && bot.quickBarSlot>=0 && bot.quickBarSlot<=8 ? bot.quickBarSlot : 0;
    if (typeof bot?._client?.write==='function') {
      const w=op
        ? dispatchInput(op,()=>bot._client.write('held_item_slot',{ slotId:hb }))
        : bot._client.write('held_item_slot',{ slotId:hb });
      if (w!==false) {
        bot.quickBarSlot=hb;
        bot.updateHeldItem?.();
        s.quickBarSynced=true;
      }
    } else {
      s.quickBarSynced=true;
    }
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
  waitForSpawn(epoch: any) {
    if (epoch!==this.epoch) return Promise.reject(error(E.EPOCH_STALE,'Spawn generation changed.'));
    const s=this.session;
    if (!s?.bot || s.ended) return Promise.reject(error(E.NOT_CONNECTED,'Bot is not connected.'));
    if (!s.gate) this.armSpawn(s);
    return s.gate.promise;
  }
  setEpoch(epoch: any) {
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
    this._sharedSubchunkCache.clear();
    this.eventBridge.resetSessionState(this.session,'epoch');
    this.emit('epoch',epoch);
    this.ledger.reset();
    const s=this.session;
    if (!s) return;
    if (s.authTimer) clearTimeout(s.authTimer);
    s.authTimer=null;
    if (!s.bot) s.controller.abort(interrupted());
    s.gate?.reject(error(E.EPOCH_STALE,'Spawn generation changed.'));
    s.gate=null;
  }
  setAutonomyStack(stack: any, stopLatch = null, { arbiter = null, isForegroundActive = null } = {}) {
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
  setStopGeneration(gen: any,sampleAt=Date.now()) {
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
  setAutonomyPolicy({autoDefend,fallWaterReflex=false}: Record<string, any>={}) {
    this.autoDefend=autoDefend!==false;
    this._fallWaterReflexEnabled=fallWaterReflex===true;
    this.autonomy.setFallWaterReflex(fallWaterReflex);
    if(!this.autonomy.fallWaterReflex)this.session?.fallWater?.interrupt('policy_disabled');
  }
  async disconnect() {
    const s=this.session;
    if (!s) return;
    this._cancelSmoothGaze(s);
    this._activeHold=null;
    this._activeControlKeys.clear();
    s.fallWater?.interrupt('disconnect');
    if (s.authTimer) clearTimeout(s.authTimer);
    s.authTimer=null;
    s.controller.abort(interrupted()); s.gate?.reject(interrupted());
    this.controls.abort(interrupted()); this.controls=new AbortController();
    this.session=null;
    this.worldQuery.clear();
    this._sharedSubchunkCache.clear();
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
    const bot=this.session?.bot, connected=Boolean(bot && !this.session?.ended);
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
      active_fenced_cells:this.verifier?.activeFencedCount?.() ?? 0,
    };
  }

  get bot() {
    if (!this.session?.bot || this.session.ended) throw error(E.NOT_CONNECTED,'No connected bot.');
    return this.session.bot;
  }
  authoritativeCount(name: any,lastSlot=45) { return this.ledger.count(name,lastSlot); }
  authoritativeInventorySeq() { return this.ledger.seq; }
  slotSnapshot() {
    const slots=Array.from({length:OFFHAND_SLOT+1},(_,slot)=>{
      const item=this.ledger.item(slot);
      return item?{...structuredClone(item),slot}:null;
    });
    return {epoch:this.epoch,inventorySeq:this.ledger.seq,slots,dimension:this.session?.bot?.game?.dimension??null,
      stale:this.ledger.inventoryStateStale};
  }

  dimension() { return this.bot.game.dimension; }
  pos() { return xyz(this.bot.entity.position); }
  snapshot() {
    const bot=this.bot, e=bot.entity, s=this.session;
    if (!s) throw error(E.NOT_CONNECTED,'No connected bot.');
    const related=s.relatedEntityIds, now=Date.now();
    for (const [id,until] of related) if (until<=now) related.delete(id);
    const nearby=(Object.values(bot.entities) as any[])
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
    const slotName=(dest: any)=>this.ledger.item(dest==='hand' ? handSlot(bot) : equipmentSlots[dest])?.name ?? null;
    const rawTod=bot.time?.timeOfDay;
    const dayPhase=dayPhaseFromTime(rawTod);
    const weather=(bot.thunderState>0) ? 'thunder' : (bot.isRaining || bot.rainState>0) ? 'rain' : 'clear';
    const feetBlock=this.rawBlock(e.position);
    const motion=new Locomotion({t:this.terrain(),bot,source:this});
    const inWater=Boolean(e.isInWater || motion.waterCell());
    const lease=(this.navigationPort?.fallWaterAuthority?.arbiter ?? this._hostArbiter)?.lease;
    const biome=feetBlock?.biome?.name ?? (feetBlock?.biome?.id!=null ? this.data.biomes?.[feetBlock.biome.id]?.name ?? null : null);
    const blockLight=Number.isFinite(feetBlock?.light) ? feetBlock.light : null;
    const effectiveSkyLight=computeEffectiveSkyLight(feetBlock?.skyLight,rawTod,weather,bot.game?.dimension);
    const light=(blockLight!=null || effectiveSkyLight!=null)
      ? Math.max(blockLight ?? 0, effectiveSkyLight ?? 0)
      : null;
    const effectsList=(Object.values(e.effects ?? {}) as any[]).map(({ id,amplifier,duration })=>({ id,amplifier,duration }));
    const containerRev=this.ledger.seq ?? 0;
    const hotbar=Array.from({ length:9 },(_,i)=>{
      const slot=36+i, it=this.ledger.item(slot);
      return {
        slot, index:i, name:it?.name ?? null, count:it?.count ?? 0,
        ...(it ? { itemRef:makeItemRef(it,{ epoch:this.epoch,containerRev,windowId:0,slot,registryData:this.data }) } : {}),
      };
    });
    return {
      epoch:this.epoch,containerRev,dimension:bot.game.dimension,ultrawarm:s.ultrawarm??null,bedWorks:this.bedWorks(),respawnAnchorWorks:this.respawnAnchorWorks(),isSleeping:Boolean(bot.isSleeping),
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
      env:{ dayPhase,weather,biome,light,...(blockLight!=null && { blockLight }),...(effectiveSkyLight!=null && { skyLight:effectiveSkyLight }) },
      inventory:this.ledger.totals(),emptySlots:bot.inventory.emptySlotCount(),
      effects:effectsList,potionEffects:effectsList,nearby,
    };
  }
  express(kind: any,{ entityId=null,targetPos=null }={}) {
    const s=this.session, bot=s?.bot;
    if (!this.reflexObserver.canRunCosmeticGaze(s,bot,{ allowExpressLease:true })) return false;
    const ent=entityId!=null ? bot.entities?.[entityId] : null;
    const pt=ent?.position
      ? vec(ent.position).offset(0,ent.eyeHeight ?? (ent.height ?? 1)*0.85,0)
      : (targetPos ? vec(targetPos) : null);
    const applyGaze=(yaw: any,pitch: any)=>this.reflexObserver.startSmoothGaze(s,bot,{ targetId:ent?.position ? entityId : null,yaw,pitch,stepImmediately:true,allowExpressLease:true });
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
  chat(line: any) { this.bot.chat(line); }
  rawBlock(pos: any) { return this.bot.blockAt(vec(pos).floored(),false); }
  _rawTerrain() { return this.rawView ??= new TerrainView(this,this.data,{ isCellUncertain:false,isNavBlocked:false,isWriteFenced:false,subchunkCache:this._sharedSubchunkCache }); }
  _placementTerrain() {
    return this.placementView ??= new TerrainView(this,this.data,{
      isNavBlocked:(k: any)=>this.isNavBlockedCell(k,{ includePrepared:false }),
      isWriteFenced:(k: any)=>this.isWriteFencedCell(k,{ includePrepared:false }),
      isCellUncertain:(k: any)=>this.isNavBlockedCell(k,{ includePrepared:false }),
      hasActiveNavFences:()=>this.hasActiveNavFences({ includePrepared:false }),
      subchunkCache:this._sharedSubchunkCache,
    });
  }
  _navigationTerrain({ ignorePreparedPacket=null }={}) {
    if (ignorePreparedPacket==null) {
      return this.view ??= new TerrainView(this,this.data,{
        isNavBlocked:(k: any)=>this.isNavBlockedCell(k),
        isWriteFenced:(k: any)=>this.isWriteFencedCell(k),
        isCellUncertain:(k: any)=>this.isNavBlockedCell(k),
        hasActiveNavFences:()=>this.hasActiveNavFences(),
        subchunkCache:this._sharedSubchunkCache,
      });
    }
    return new TerrainView(this,this.data,{
      isNavBlocked:(k: any)=>this.isNavBlockedCell(k,{ ignorePreparedPacket }),
      isWriteFenced:(k: any)=>this.isWriteFencedCell(k,{ ignorePreparedPacket }),
      isCellUncertain:(k: any)=>this.isNavBlockedCell(k,{ ignorePreparedPacket }),
      hasActiveNavFences:()=>this.hasActiveNavFences({ ignorePreparedPacket }),
      subchunkCache:this._sharedSubchunkCache,
    });
  }
  terrain() {
    return this._navigationTerrain();
  }
  scanAround(opts: Record<string, any>={}) {
    return scanAround(this,{
      ...opts,
      isCellUncertain:opts?.isCellUncertain ?? ((k: any)=>this.isNavBlockedCell(k)),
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
  respawnAnchorWorks() {
    const s=this.session;
    if (!s) return false;
    if (s.dimensionMeta && typeof s.dimensionMeta.respawnAnchorWorks==='boolean') return s.dimensionMeta.respawnAnchorWorks;
    const rawDim=s.bot?.game?.dimension ?? s.dimensionType ?? s.dimension ?? null;
    const dim=typeof rawDim==='string' ? rawDim.replace(/^minecraft:/,'') : null;
    return dim==='the_nether';
  }
  itemCooldownRemainingMs(itemName: string, now=Date.now()) {
    const s=this.session;
    if (!s || !itemName) return 0;
    const clean=String(itemName).replace(/^minecraft:/,'');
    let until=s.itemCooldowns?.get(clean) ?? 0;
    if (clean==='shield' && Number.isFinite(s.shieldDisabledUntil)) {
      until=Math.max(until,s.shieldDisabledUntil);
    }
    return Math.max(0,until-now);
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
  knownContainers(radius=32,origin: any=null) {
    const s=this.session, bot=s?.bot;
    if (!bot?.entity?.position || !this.containerMemory) return [];
    const base=origin ?? xyz(bot.entity.position);
    const dim=bot.game?.dimension ?? s?.dimension ?? 'overworld';
    return this.containerMemory.query(radius,base,{ epoch:this.epoch,dimension:dim,includeStale:true })
      .map(rec=>({
        pos:rec.canonicalPos,
        ...(rec.partnerPos && { partnerPos:rec.partnerPos }),
        containerType:rec.containerType,
        title:rec.title,
        stale:rec.stale,
        updatedAt:rec.updatedAt,
        items:rec.slots.map((slotItem: any,slotIndex: any)=>slotItem ? { slot:slotIndex,name:slotItem.name,count:slotItem.count??1 } : null).filter(Boolean),
      }));
  }
  workPose() { return WorldGeometry.pose(this.bot.entity); }
  geometry(terrain=this.terrain()) { return new WorldGeometry(terrain); }
  bindNavigation(port: any) {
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
      if (this.verifier && this.verifier !== port.verifier) {
        this.verifier.dispose?.();
      }
      this.verifier=port.verifier;
      if (this.actionTxn) this.actionTxn.placementVerifier=port.verifier;
    }
  }
  _navigationTimingCtx(ctx: Record<string, any>={}) {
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
  navigate(goal: any,spec: any,ctx: Record<string, any>={}) {
    return this.operation(ctx,(op: any)=>{
      const leash=ctx.leash??(op.isReflex && goal.kind==='retreat' ? this.activeLeash(op.bot) : null);
      return this.runNavigation(leash?Goals.withLeash(goal,leash):goal,spec,deriveOperationContext(op,this._navigationTimingCtx(ctx)));
    });
  }
  navigateShortStep(goal: any,spec: any,ctx: Record<string, any>={}) {
    return this.operation(ctx,(op: any)=>new NavigationEngine(this._navigationHost(op)).shortStep(
      goal,spec,deriveOperationContext(op,this._navigationTimingCtx(ctx))));
  }
  harvestToolPolicy(raw: any,bot=this.bot) {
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
    let harvestToolNames: Set<string> | null = null;
    if (requireHarvestTool && !botDef?.harvestTools && mcDef?.harvestTools) {
      harvestToolNames = new Set<string>();
      for (const tid of Object.keys(mcDef.harvestTools)) {
        const itemName=this.data.items[Number(tid)]?.name;
        if (itemName) harvestToolNames.add(itemName);
      }
    }
    return { requireHarvestTool,harvestToolNames };
  }
  worldSnapshot(scope: Record<string, any>={}) {
    return this.worldQuery.snapshot({
      epoch:this.epoch,
      dimension:this.session?.bot?.game?.dimension ?? this.session?.dimension ?? 'overworld',
      ...(scope && typeof scope==='object' ? scope : {}),
    });
  }
  toolSnapshot(scope: Record<string, any>={}) {
    const bot=this.bot;
    const items: any[]=[];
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
    if (!s || !ids?.size) return [];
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
  _navigationHost(op: any,{readOnly=false}: Record<string, any>={}): Record<string, unknown> {
    const {bot}=op, port=this.navigationPort??this;
    if (!readOnly) this._wrapBotGenericPlace(bot);
    const denyWrite=()=>{ throw error(E.POLICY_DENIED,'Read-only navigation probe cannot perform physical writes.'); };
    return {bot,body:this,terrain:this._navigationTerrain(),
      terrainForPrepared:(packet: any)=>this._navigationTerrain({ ignorePreparedPacket:packet }),
      verifier:this.verifier,actionTxn:this.actionTxn,
      memory:this.session?.navigationMemory,worldProfile:this.navigationPort?.profile??this.profile.name,
      blockPolicy:port.blockPolicy,dimension:()=>bot.game.dimension,rawBlock:(p: any)=>this.rawBlock(p),
      isCellUncertain:(k: any)=>this.isNavBlockedCell(k),
      isNavBlocked:(k: any)=>this.isNavBlockedCell(k),
      isWriteFenced:(k: any)=>this.isWriteFencedCell(k),
      excludedDrops:()=>this._resolveExcludedDropPositions(),
      now:()=>performance.now(),
      miningCost:(pos: any,medium: any)=>{
        const raw=this.rawBlock(pos);
        const policy=this.harvestToolPolicy(raw,bot);
        return this.digAndPlace.miningChoice(raw,op,{medium,...policy}).costMs;
      },
      refreshScaffolds:readOnly?null:async (ctx: any)=>{
        if (!this.ledger.inventoryStateStale || !bot._syncWindow) return false;
        await this.windowTransport.syncPlayerInventory(ctx,()=>!this.ledger.inventoryStateStale,this.windowTransport.inventoryWaitMs(ctx,800));
        ctx.guard();
        return true;
      },
      aim:readOnly?denyWrite:(p: any)=>op.wait(bot.lookAt(p,true)),
      cut:readOnly?denyWrite:(block: any,pos: any,authorize: any,ctx: any)=>{
        const policy=this.harvestToolPolicy(block,bot);
        return this.digAndPlace.cutBlock(block,pos,deriveOperationContext(op,ctx),authorize,this.verifier,policy);
      },
      useDoor:readOnly?denyWrite:(pos: any,hit: any,ctx: any)=>{
        const sent=dispatchInput(deriveOperationContext(op,ctx),()=>this.useInput(bot,pos,hit));
        if (sent!==false) op._mutated=true;
        return sent;
      },
    };
  }
  async runNavigation(goal: any,spec: any,op: any) {
    const host=this._navigationHost(op,{readOnly:false});
    const result=await (goal.escape && goal.vitalPlan ? runSelectedVitalExit(this,host,goal,spec,op)
      : new NavigationEngine(host).run(goal,spec,op));
    op.recordNavigationTiming?.(result.timing);
    return result;
  }
  probeNavigation(goalSet: any,spec: Record<string, any>={},ctx: Record<string, any>={}) {
    const s=this.session, bot=this.bot;
    if (!s) throw error(E.NOT_CONNECTED,'No connected bot.');
    const epoch=ctx.epoch ?? this.epoch;
    const timing=this._navigationTimingCtx(ctx);
    const { stopGeneration }=timing;
    const signal=AbortSignal.any([this.controls.signal,...(ctx.signal ? [ctx.signal] : [])]);
    const guard=()=>{
      check(signal);
      ctx.guard?.();
      if (epoch!==this.epoch || this.session!==s || !s || s.ended) throw error(E.EPOCH_STALE,'Body generation changed.');
      if (stopGeneration!==this.stopGeneration) throw interrupted();
    };
    const readOp={ bot,guard,signal,epoch,...timing };
    return new NavigationEngine(this._navigationHost(readOp,{readOnly:true})).probe(goalSet,spec,readOp);
  }
  blockAt(pos: any) { const b=this.rawBlock(pos); return b ? normalize(b.name) : null; }
  observedBlock(pos: any) {
    const k=key(pos), t=this.terrain().at(pos);
    if(!t.loaded || this.isNavBlockedCell(k))return null;
    // Client chunks are populated by inbound world data. Unconfirmed geometry
    // stays excluded until a matching inbound update clears the geometry fence.
    return {epoch:this.epoch,pos,state:t.isAir?'air':t.name,stateId:t.stateId,properties:t.properties};
  }
  isPassable(pos: any) {
    const b=this.rawBlock(pos);
    return !!b && !b.solid && b.boundingBox==='empty' && !['water','lava','fire','soul_fire'].includes(normalize(b.name));
  }
  blocksSight(pos: any) { const b=this.rawBlock(pos); return !b || b.boundingBox==='block'; }
  isFullBlock(name: any) {
    const collision=this.data.blockCollisionShapes, id=collision.blocks[name];
    const full=(i: any)=>{
      const shapes=collision.shapes[i];
      return shapes?.length===1 && shapes[0].every((v: any,k: any)=>v===(k<3?0:1));
    };
    return Array.isArray(id) ? id.every(full) : !!full(id);
  }
  nearbyEntities(radius: any, origin: any = null, username?: any) {
    const bot=this.bot, defs=this.data.entitiesByName, base=origin ?? bot.entity.position;
    return (Object.values(bot.entities) as any[]).filter(e=>e!==bot.entity && e.position && e.isValid!==false &&
      (username===undefined || e.username===username || e.name===username) && distance(e.position,base)<=radius).map(e=>{
      const dist=Number(distance(e.position,base).toFixed(2));
      const category=isPlayerEntity(e) ? 'player' : isHostileEntity(e,defs) ? 'hostile' : 'passive';
      const health=getEntityHealth(e);
      const metaFields=extractEntityMetaFields(e);
      return {id:e.id,uuid:e.uuid,name:e.name,username:e.username,type:e.type,category,distance:dist,
        ...(health!==null && {health}),...metaFields,pos:xyz(e.position),width:e.width,height:e.height};
    }).sort((a,b)=>(a.distance-b.distance) || (a.id-b.id));
  }
  trackPlayer(player: any) {
    const s=this.session, bot=this.bot, epoch=this.epoch, dim=bot.game.dimension;
    const e=(Object.values(bot.entities) as any[]).find(e=>e!==bot.entity && e.isValid!==false &&
      isPlayerEntity(e) && (e.username??e.name)===player);
    const uuid=e?.uuid;
    // Entity IDs can be reused, including by the same account after respawn.
    return ()=>e && s && s===this.session && !s.ended && this.epoch===epoch && bot.game.dimension===dim && (!e.dimension || e.dimension===dim) &&
      bot.entities[e.id]===e && e.uuid===uuid && (e.username??e.name)===player && e.isValid!==false && e.position &&
      distance(e.position,bot.entity.position)<=64 && this.rawBlock(e.position) ?
      {id:e.id,uuid:e.uuid,pos:xyz(e.position),width:e.width,height:e.height,eyeHeight:e.eyeHeight} : null;
  }
  lookAt(point: any,ctx: any) {
    return this.operation(ctx,async (op: any)=>{
      const {bot,wait,signal,guard,isReflex}=op;
      guard();
      if (signal.aborted) throw abortReason(signal);
      const reflex=ctx?.isReflex ?? isReflex;
      const instant=ctx?.instant !== undefined ? ctx.instant !== false : !reflex;
      const s=this.session;
      if(reflex && s)s.idleGaze=true;
      // Finish Mineflayer's smooth look task at the current angle if the owner revokes the lease.
      const cancel=()=>{ try { const cur=bot.entity; if (cur) Promise.resolve(bot.look?.(cur.yaw,cur.pitch,true)).catch(()=>{}); } catch {} };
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
            this.sendLookPacket?.(tyaw,tpitch,deriveOperationContext(op,{ markFirstInput:undefined }));
          }
        }
        guard();
        return viewCosine(bot.entity,point)>=Math.cos(Math.PI/90);
      }
      finally {if(reflex && s)s.idleGaze=false;}
    });
  }
  droppedItems(radius: any, origin = null) {
    const bot=this.bot, base=origin ?? bot.entity.position;
    return (Object.values(bot.entities) as any[]).filter(e=>e?.name==='item' && !this.session?.excludedDropIds.has(e.id) && e.isValid!==false && e.position &&
      distance(e.position,base)<=radius)
      .map(e=>{
        const stack=safeDroppedItem(bot,e);
        return stack && {id:e.id,item:stack.name,count:stack.count??1,nbt:stack.nbt??null,
          distance:Number(distance(e.position,base).toFixed(2)),
          spawnSeq:this.session?.trackedDrops.get(e.id)?.spawnSeq,pos:xyz(e.position)};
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

  track(promise: any) {
    const task=Promise.resolve(promise);
    this.pending.add(task);
    task.then(()=>this.pending.delete(task),()=>this.pending.delete(task));
    return task;
  }
  operation(ctx: any,fn: any,cap=null,target=null) {
    ctx.guard();
    const s=this.session, bot=this.bot;
    if (!s) throw error(E.NOT_CONNECTED,'No connected bot.');
    if(s.fallWater?.lease)throw error(E.BODY_BUSY,'Fall-water owns the body.');
    const epoch=this.epoch;
    const signal=AbortSignal.any([this.controls.signal,...(ctx.signal?[ctx.signal]:[])]);
    const guard=()=>{
      check(signal); ctx.guard();
      if (epoch!==this.epoch || this.session!==s || !s || s.ended) throw error(E.EPOCH_STALE,'Body generation changed.');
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
    const wait=(promise: any)=>abortable(this.track(promise),signal);
    const timing=this._navigationTimingCtx(ctx);
    const op=deriveOperationContext({
      ...timing,bot,guard,signal,softYieldSignal:ctx.softYieldSignal ?? null,wait,epoch,isReflex,reflexHazard,
      mutationRecord:ctx.mutationRecord,
      _dispatched:false,
      _mutated:false,
      _trackMutationOnly:false,
      ...(reflexExitKey!=null && { reflexExitKey }),
      ...(reflexIntent!=null && { reflexIntent }),
    });
    const tactical=s.tactical, dimension=bot.game?.dimension;
    const record=(reason: any,pos: any)=>{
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
  attackEntity(opts: Record<string, any>={},ctx: Record<string, any>={}) {
    return this.operation(ctx,async (op: any)=>{
      op._trackMutationOnly=true;
      return runCombatEncounter(this,deriveOperationContext(op,{
        stopGeneration:ctx.stopGeneration ?? this.stopGeneration,
      }),{
        ...opts,
        leash:opts.leash ?? ctx?.leash,
        reflexTargetId:op.isReflex ? ctx?.targetId : undefined,
      });
    });
  }
  _releaseActiveHold(session: any,bot: any,activeHold=this._activeHold,hadShield=Boolean(session?.shieldRaised)) {
    if (this._activeHold===activeHold) this._activeHold=null;
    if (session) {
      session.shieldRaised=false;
      session.shieldRaisedAt=null;
    }
    if ((activeHold?.isBow || (bot?.usingHeldItem && !hadShield && bot?.heldItem?.name==='bow')) && bot) {
      if (!cancelHeldUse(bot,{isBow:true,currentQuickBarSlot:activeHold?.quickBarSlot??bot.quickBarSlot})) return false;
    } else if (activeHold?.release) {
      return activeHold.release()!==false;
    } else if (activeHold || hadShield || bot?.usingHeldItem) {
      bot?.deactivateItem?.();
    }
    return true;
  }
  _releaseControlKeysOnly(bot: any) {
    const keys=[...this._activeControlKeys];
    this._activeControlKeys.clear();
    for (const keyName of keys) bot?.setControlState?.(keyName,false);
    if (bot?.jumpQueued) bot.jumpQueued=false; // clearControlStates leaves this one-tick input latched
  }
  releaseControlKeys({ abortDig=false }: Record<string, any>={}) {
    const session=this.session, bot=session?.bot;
    this._releaseControlKeysOnly(bot);
    if (abortDig && bot?.targetDigBlock) bot.stopDigging?.();
    const holdOk=this._releaseActiveHold(session,bot);
    return Boolean(holdOk && !bot?.targetDigBlock && !bot?.currentWindow && !this.prepared && !(session?.playerCursor || bot?.inventory?.selectedItem || bot?.currentWindow?.selectedItem));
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
    let timer: any;
    let timedOut = false;
    try {
      const runStops=async (passActiveHold: any, passHadShield: boolean)=>{
        const stops=[
          ()=>this.prepared?.release(),
          ()=>bot?.stopDigging?.(),
          ()=>this._releaseControlKeysOnly(bot),
          ()=>bot?.clearControlStates?.(),
          ()=>{
            if (passActiveHold || passHadShield || this._activeHold || session?.shieldRaised || bot?.usingHeldItem) {
              if (!this._releaseActiveHold(session,bot,passActiveHold ?? this._activeHold,Boolean(passHadShield || session?.shieldRaised))) return false;
            }
            const winClosed=this.closeWindowSafely(session,bot,bot?.currentWindow);
            if (winClosed===false) return false;
          },
        ];
        if (bot?.jumpQueued) bot.jumpQueued=false;
        return Promise.all(stops.map(async stop=>stop()));
      };
      const quiet=(async ()=>{
        const firstResults=await runStops(activeHold,hadShield);
        await Promise.allSettled([...this.pending]);
        if (timedOut || this.controls!==controller || this.session!==session) return false;
        const finalResults=await runStops(null,false);
        return !firstResults.includes(false) && !finalResults.includes(false) &&
          !bot?.targetDigBlock && !bot?.currentWindow && !this.prepared &&
          !(session?.playerCursor || bot?.inventory?.selectedItem || bot?.currentWindow?.selectedItem);
      })().catch(()=>false);
      return await Promise.race([quiet,new Promise<boolean>(resolve=>{
        timer=setTimeout(()=>{ timedOut=true; resolve(false); },1500);
        timer?.unref?.();
      })]);
    } catch { return false; }
    finally {
      clearTimeout(timer);
      if (this.controls===controller) this.controls=new AbortController();
    }
  }
  recordReflexOutcome(entry: Record<string, any>={}) {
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
      item:entry.item ?? meta?.item ?? entry.args?.held ?? entry.args?.item ?? null,
      slot:entry.slot ?? meta?.slot ?? null,
      foodLevel:entry.foodLevel ?? meta?.foodLevel ?? this.session?.bot?.food ?? null,
      epoch:entry.epoch??this.epoch,
      stopGeneration:entry.stopGeneration??this.stopGeneration,
      now:entry.now??entry.at??Date.now(),
      pos:entryPos,
      localSectionRev,
      sectionRev:entry.sectionRev??meta?.sectionRev??this.worldQuery.sectionRev??0,
    });
  }

  // Shared driver core helpers
  authoritativeItems(bot: Parameters<typeof readAuthoritativeItems>[1], start = 9, end = 46) {
    return readAuthoritativeItems(this.ledger, bot, start, end);
  }
  dropNames(name: string, item: unknown): Set<string> { return resolveBlockDropNames(this.data?.blockLoot, name, item); }
  waitForCondition(op: Parameters<typeof waitForDriverCondition>[0], checkFn: () => boolean, timeoutMs: number, events: Parameters<typeof waitForDriverCondition>[3]) {
    return waitForDriverCondition(op, checkFn, timeoutMs, events);
  }
  isProtectedCell(pos: Vec3Like, dimension: string | null | undefined) { return isDriverProtectedCell(this, pos, dimension); }
  useInput(bot: Parameters<typeof sendBlockPlace>[0], pos: Vec3Like, { normal, delta }: Record<string, unknown>) {
    return sendBlockPlace(bot, { pos, normal, cursor: delta });
  }

  // Thin forwarding facade to composed sub-controllers (external API surface)
  v5Use(args: Parameters<typeof executeUse>[1], ctx: Parameters<typeof executeUse>[2]) { return executeUse(this, args, ctx); }
  v5Window(args: Parameters<typeof executeWindow>[1], ctx: Parameters<typeof executeWindow>[2]) { return executeWindow(this, args, ctx); }
  v5InspectWindow() { return inspectWindow(this); }
  v5Look(args: Parameters<typeof executeLook>[1], ctx: Parameters<typeof executeLook>[2]) { return executeLook(this, args, ctx); }
  v5Control(args: Parameters<typeof executeControl>[1], ctx: Parameters<typeof executeControl>[2]) { return executeControl(this, args, ctx); }
  v5Wait(args: Parameters<typeof executeWait>[1], ctx: Parameters<typeof executeWait>[2]) { return executeWait(this, args, ctx); }
  v5Drop(args: Parameters<typeof executeDrop>[1], ctx: Parameters<typeof executeDrop>[2]) { return executeDrop(this, args, ctx); }
  v5Move(args: Record<string, unknown> = {}, ctx: Record<string, unknown> = {}) { return executeMove(this, args, ctx); }

  // Reflex observer facade
  markRelated(...args: Parameters<DriverReflexObserver['markRelated']>) { return this.reflexObserver.markRelated(...args); }
  ownOxygenLevel() { return this.reflexObserver.ownOxygenLevel(); }
  ownAirSupply(...args: Parameters<DriverReflexObserver['ownAirSupply']>) { return this.reflexObserver.ownAirSupply(...args); }
  _recordDamageSample(...args: Parameters<DriverReflexObserver['recordDamageSample']>) { return this.reflexObserver.recordDamageSample(...args); }
  computeThreatSample(...args: Parameters<DriverReflexObserver['computeThreatSample']>) { return this.reflexObserver.computeThreatSample(...args); }
  recordForegroundAnchor(...args: Parameters<DriverReflexObserver['recordForegroundAnchor']>) { return this.reflexObserver.recordForegroundAnchor(...args); }
  foregroundAnchors(...args: Parameters<DriverReflexObserver['foregroundAnchors']>) { return this.reflexObserver.foregroundAnchors(...args); }
  recentAttackers(...args: Parameters<DriverReflexObserver['recentAttackers']>) { return this.reflexObserver.recentAttackers(...args); }
  currentHazard() { return this.reflexObserver.currentHazard(); }
  hasActiveHazard(...args: Parameters<DriverReflexObserver['hasActiveHazard']>) { return this.reflexObserver.hasActiveHazard(...args); }
  activeLeash(...args: Parameters<DriverReflexObserver['activeLeash']>) { return this.reflexObserver.activeLeash(...args); }
  _sampleReflexMotion(...args: Parameters<DriverReflexObserver['sampleReflexMotion']>) { return this.reflexObserver.sampleReflexMotion(...args); }
  vitalExits(...args: Parameters<DriverReflexObserver['vitalExits']>) { return this.reflexObserver.vitalExits(...args); }
  stampReflex(...args: Parameters<DriverReflexObserver['stampReflex']>) { return this.reflexObserver.stampReflex(...args); }
  reflexContext(...args: Parameters<DriverReflexObserver['reflexContext']>) { return this.reflexObserver.reflexContext(...args); }
  _planDefense(...args: Parameters<DriverReflexObserver['planDefense']>) { return this.reflexObserver.planDefense(...args); }
  resampleReflex(...args: Parameters<DriverReflexObserver['resampleReflex']>) { return this.reflexObserver.resampleReflex(...args); }
  _cancelSmoothGaze(...args: Parameters<DriverReflexObserver['cancelSmoothGaze']>) { return this.reflexObserver.cancelSmoothGaze(...args); }
  _tickSmoothGaze(...args: Parameters<DriverReflexObserver['tickSmoothGaze']>) { return this.reflexObserver.tickSmoothGaze(...args); }
  tacticalFrame() { return this.reflexObserver.tacticalFrame(); }
  observeReflex(...args: Parameters<DriverReflexObserver['observeReflex']>) { return this.reflexObserver.observeReflex(...args); }

  // Window transport facade
  _recordOpenedContainerSnapshot(...args: Parameters<WindowTransport['recordOpenedContainerSnapshot']>) { return this.windowTransport.recordOpenedContainerSnapshot(...args); }
  captureSlotPacket(...args: Parameters<WindowTransport['captureSlotPacket']>) { return this.windowTransport.captureSlotPacket(...args); }
  inventoryWindow(...args: Parameters<WindowTransport['inventoryWindow']>) { return this.windowTransport.inventoryWindow(...args); }
  withPinnedWindowClick(...args: Parameters<WindowTransport['withPinnedWindowClick']>) { return this.windowTransport.withPinnedWindowClick(...args); }
  withDynamicWindowClick(...args: Parameters<WindowTransport['withDynamicWindowClick']>) { return this.windowTransport.withDynamicWindowClick(...args); }
  inventoryWaitMs(...args: Parameters<WindowTransport['inventoryWaitMs']>) { return this.windowTransport.inventoryWaitMs(...args); }
  inventoryEvidence(...args: Parameters<WindowTransport['inventoryEvidence']>) { return this.windowTransport.inventoryEvidence(...args); }
  inventoryReady(...args: Parameters<WindowTransport['inventoryReady']>) { return this.windowTransport.inventoryReady(...args); }
  inventoryClick(...args: Parameters<WindowTransport['inventoryClick']>) { return this.windowTransport.inventoryClick(...args); }
  _dispatchRawWindowClick(...args: Parameters<WindowTransport['dispatchRawWindowClick']>) { return this.windowTransport.dispatchRawWindowClick(...args); }
  moveInventoryStack(...args: Parameters<WindowTransport['moveInventoryStack']>) { return this.windowTransport.moveInventoryStack(...args); }
  syncWindowOnce(...args: Parameters<WindowTransport['syncWindowOnce']>) { return this.windowTransport.syncWindowOnce(...args); }
  syncEvidence(...args: Parameters<WindowTransport['syncEvidence']>) { return this.windowTransport.syncEvidence(...args); }
  syncPlayerInventory(...args: Parameters<WindowTransport['syncPlayerInventory']>) { return this.windowTransport.syncPlayerInventory(...args); }
  closeAbandonedPacketWindow(...args: Parameters<WindowTransport['closeAbandonedPacketWindow']>) { return this.windowTransport.closeAbandonedPacketWindow(...args); }
  closeWindowSafely(...args: Parameters<WindowTransport['closeWindowSafely']>) { return this.windowTransport.closeWindowSafely(...args); }

  // Equip facade
  _unequipHand(...args: Parameters<EquipExecutor['unequipHand']>) { return this.equipExecutor.unequipHand(...args); }
  equip(...args: Parameters<EquipExecutor['equip']>) { return this.equipExecutor.equip(...args); }
  equipItem(...args: Parameters<EquipExecutor['equipItem']>) { return this.equipExecutor.equipItem(...args); }
  executePrepSteps(...args: Parameters<EquipExecutor['executePrepSteps']>) { return this.equipExecutor.executePrepSteps(...args); }

  // Dig & place facade
  workHit(...args: Parameters<DigAndPlaceDriver['workHit']>) { return this.digAndPlace.workHit(...args); }
  sendLookPacket(...args: Parameters<DigAndPlaceDriver['sendLookPacket']>) { return this.digAndPlace.sendLookPacket(...args); }
  aimOnWire(...args: Parameters<DigAndPlaceDriver['aimOnWire']>) { return this.digAndPlace.aimOnWire(...args); }
  placeHit(...args: Parameters<DigAndPlaceDriver['placeHit']>) { return this.digAndPlace.placeHit(...args); }
  prepareJumpPlacement(...args: Parameters<DigAndPlaceDriver['prepareJumpPlacement']>) { return this.digAndPlace.prepareJumpPlacement(...args); }
  preparePlacement(...args: Parameters<DigAndPlaceDriver['preparePlacement']>) { return this.digAndPlace.preparePlacement(...args); }
  placementInput(...args: Parameters<DigAndPlaceDriver['placementInput']>) { return this.digAndPlace.placementInput(...args); }
  sendPlacement(...args: Parameters<DigAndPlaceDriver['sendPlacement']>) { return this.digAndPlace.sendPlacement(...args); }
  pickup(...args: Parameters<DigAndPlaceDriver['pickup']>) { return this.digAndPlace.pickup(...args); }
  cutBlock(...args: Parameters<DigAndPlaceDriver['cutBlock']>) { return this.digAndPlace.cutBlock(...args); }
  digAt(...args: Parameters<DigAndPlaceDriver['digAt']>) { return this.digAndPlace.digAt(...args); }

  // Craft facade
  craft(...args: Parameters<CraftExecutor['craft']>) { return this.craftExecutor.craft(...args); }
  findRecipes(...args: Parameters<CraftExecutor['findRecipes']>) { return this.craftExecutor.findRecipes(...args); }
}
