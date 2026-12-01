import { BodyPort } from './body-port-base.js';
import { ContractError, ERROR_CODES as E } from '../contracts/index.js';

// The factory binds a local profile to a driver. Raw bots never leave the driver.
// serverBlock must originate from an inbound block-state packet, not Mineflayer's blockUpdate.
export class MineflayerAdapter extends BodyPort {
  constructor({ createDriver, ...options } = {}) {
    super(options);
    this.createDriver = createDriver;
  }
  async connect(profile, epoch) {
    if (!this.createDriver) throw new ContractError(E.NOT_CONNECTED,'No Mineflayer driver configured for ' + profile);
    this.profile = profile; this.setEpoch(epoch);
    const driver = this.driver = this.createDriver(profile);
    driver.bindNavigation?.(this);
    driver.setAutonomyPolicy?.({autoDefend:this.autoDefend??true,fallWaterReflex:this.fallWaterReflex});
    if(this.stopGeneration!=null)driver.setStopGeneration?.(this.stopGeneration,this.stopSampleAt);
    // The driver stamps packets at receipt, before dispatching async callbacks.
    this.listenersByType = new Map();
    for (const type of ['auth','serverBlock','serverInventory','serverEquipment','lifecycle','chat','environment','reflex','drop','vital_trapped','readiness']) {
      const relay = packet => {
        if (this.driver !== driver || packet.epoch !== this.epoch) return;
        if (type==='serverInventory') this.invSeq=packet.seq ?? this.invSeq+1;
        this.emit(type, packet);
      };
      driver.on(type,relay); this.listenersByType.set(type,relay);
    }
    await driver.connect(epoch);
  }
  setEpoch(epoch) { super.setEpoch(epoch); this.driver?.setEpoch(epoch); }
  setStopGeneration(gen,sampleAt=Date.now()) {
    this.stopGeneration=gen;this.stopSampleAt=sampleAt;this.driver?.setStopGeneration?.(gen,sampleAt);
  }
  setAutonomyPolicy(policy) { super.setAutonomyPolicy(policy);this.driver?.setAutonomyPolicy?.(policy); }
  waitForSpawn(epoch) { return this.driver.waitForSpawn(epoch); }
  async disconnect() {
    const driver = this.driver;
    if (!driver) return;
    for (const [type,fn] of this.listenersByType ?? []) driver.off(type,fn);
    this.driver = null; await driver.disconnect();
  }
  stopControls() { return this.driver.stopControls(); }
  releaseControlKeys(opts) { return this.driver?.releaseControlKeys?.(opts); }
  telemetry() { return this.driver?.telemetry?.() ?? null; }
  tacticalFrame() { return this.driver?.tacticalFrame?.() ?? null; }
  readinessState() { return this.driver?.readinessState?.() ?? 'offline'; }
  snapshot() { return this.driver.snapshot(); }
  dimension() { return this.driver?.dimension?.() ?? this.snapshot().dimension; }
  get usesNavigationEngine() { return this.driver?.usesNavigationEngine ?? false; }
  terrain() { return this.driver?.terrain?.() ?? super.terrain(); }
  workPose() { return this.driver?.workPose?.() ?? super.workPose(); }
  hasActiveHazard(hazard) { return this.driver?.hasActiveHazard?.(hazard) ?? false; }
  resampleReflex(intent,ctx) { return this.driver?.resampleReflex ? this.driver.resampleReflex(intent,ctx) : null; }
  reflexContext(id,args,ctx) { return this.driver?.reflexContext?.(id,args,ctx); }
  recordReflexOutcome(entry) { return this.driver?.recordReflexOutcome?.(entry); }
  recordForegroundAnchor(opts) { return this.driver?.recordForegroundAnchor?.(opts); }
  navigate(goal,routeSpec,ctx) { return this.driver.navigate(goal,routeSpec,ctx); }
  probeNavigation(goalSet,routeSpec,ctx) { return this.driver.probeNavigation(goalSet,routeSpec,ctx); }
  blockAt(pos) { return this.driver.blockAt(pos); }
  observedBlock(pos) { return this.driver.observedBlock(pos); }
  isPassable(pos) { return this.driver.isPassable?.(pos) ?? super.isPassable(pos); }
  blocksSight(pos) { return this.driver.blocksSight?.(pos) ?? super.blocksSight(pos); }
  authoritativeCount(name, lastSlot = 45) { return this.driver.authoritativeCount?.(name, lastSlot) ?? super.authoritativeCount(name, lastSlot); }
  authoritativeInventorySeq() { return this.driver.authoritativeInventorySeq?.() ?? super.authoritativeInventorySeq(); }
  slotSnapshot() { return this.driver?.slotSnapshot ? this.driver.slotSnapshot() : super.slotSnapshot(); }
  isFullBlock(name) { return this.driver.isFullBlock(name); }
  knownContainers(radius, origin) { return this.driver?.knownContainers ? this.driver.knownContainers(radius, origin) : super.knownContainers(radius, origin); }
  bedWorks() { return this.driver?.bedWorks ? this.driver.bedWorks() : super.bedWorks(); }
  express(kind, opts) { return this.driver?.express ? this.driver.express(kind, opts) : super.express(kind, opts); }
  preparePlacement(packet,ctx) { return this.driver.preparePlacement?.(packet,ctx); }
  prepareJumpPlacement(op,hit) { return this.driver.prepareJumpPlacement?.(op,hit); }
  placementInput(packet,ctx) { return this.driver.placementInput(packet,ctx); }
  sendPlacement(packet,ctx) { return this.driver.sendPlacement(packet,ctx); }
  nearbyEntities(radius, origin = null, username) {return this.driver.nearbyEntities(radius, origin, username);}
  trackPlayer(player) {return this.driver.trackPlayer(player);}
  lookAt(point,ctx) {return this.driver.lookAt(point,ctx);}
  get excludedDropIds() {return this.driver?.session?.excludedDropIds;}
  droppedItems(radius, origin = null) {return this.driver.droppedItems(radius, origin);}
  findBlocks(opts) { return this.driver.findBlocks(opts); }
  findBlocksAsync(opts,ctx) { return this.driver.findBlocksAsync(opts,ctx); }
  observeBlocks(opts,ctx) {
    return typeof this.driver?.observeBlocks === 'function'
      ? this.driver.observeBlocks(opts, ctx)
      : super.observeBlocks(opts, ctx);
  }
  observeBox(opts,ctx) {
    return typeof this.driver?.observeBox === 'function'
      ? this.driver.observeBox(opts, ctx)
      : super.observeBox(opts, ctx);
  }
  findRecipes(opts) { return this.driver.findRecipes?.(opts) ?? []; }
  inspectWindow() { return this.driver.v5InspectWindow(); }
  worldQuery() { return this.driver?.worldQuery ?? null; }
  worldSnapshot(scope) {
    const snap = this.driver.worldSnapshot(scope);
    const mem = this.driver?.session?.navigationMemory;
    if (!mem?.pendingDoors?.size || !snap?.readCell) return snap;
    return {
      ...snap,
      readCell: pos => {
        const res = snap.readCell(pos);
        if (res?.state !== 'known' || !res.pos) return res;
        const k = [res.pos.x, res.pos.y, res.pos.z].join(',');
        const scopeOk = (mem.epoch == null || mem.epoch === snap.scope?.epoch) &&
          (mem.dimension == null || mem.dimension === snap.scope?.dimension);
        if (scopeOk && mem.pendingDoors.has(k)) {
          return { ...res, state: 'uncertain', status: 'uncertain', uncertain: true };
        }
        return res;
      },
    };
  }
  toolSnapshot(scope) { return this.driver.toolSnapshot(scope); }
  threatSample() { return this.driver.threatSample(); }
  wait(opts,ctx) { return this.driver.v5Wait(opts,ctx); }
  look(opts,ctx) { return this.driver.v5Look(opts,ctx); }
  control(opts,ctx) { return this.driver.v5Control(opts,ctx); }
  move(opts,ctx) { return this.driver.v5Move(opts,ctx); }
  equipItem(opts,ctx) { return this.driver.equipItem(opts,ctx); }
  use(opts,ctx) { return this.driver.v5Use(opts,ctx); }
  attackEntity(opts,ctx) { return this.driver.attackEntity(opts,ctx); }
  drop(opts,ctx) { return this.driver.v5Drop(opts,ctx); }
  window(opts,ctx) { return this.driver.v5Window(opts,ctx); }
  chat(line) { return this.driver.chat(line); }
  digAt(opts,ctx) {
    return this.driver.digAt(opts,ctx,pos => { ctx.guard(); this.authorize('dig',pos); },this.verifier);
  }
}
