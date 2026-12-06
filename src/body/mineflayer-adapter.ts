import { BODY_RELAY_EVENTS, BodyPort } from './body-port-base.js';
import { ContractError, ERROR_CODES as E } from '../contracts/index.js';

// The factory binds a local profile to a driver. Raw bots never leave the driver.
// serverBlock must originate from an inbound block-state packet, not Mineflayer's blockUpdate.
export class MineflayerAdapter extends BodyPort {
  declare createDriver: any;
  declare listenersByType: Map<string, any> | null;

  constructor({ createDriver, ...options }: Record<string, any> = {}) {
    super(options);
    this.createDriver = createDriver;
  }
  async connect(profile: any, epoch: any) {
    if (!this.createDriver) throw new ContractError(E.NOT_CONNECTED,'No Mineflayer driver configured for ' + profile);
    this.profile = profile; this.setEpoch(epoch);
    const driver = this.driver = this.createDriver(profile);
    driver.bindNavigation?.(this);
    driver.setAutonomyPolicy?.({autoDefend:this.autoDefend??true,fallWaterReflex:this.fallWaterReflex});
    if(this.stopGeneration!=null)driver.setStopGeneration?.(this.stopGeneration,this.stopSampleAt);
    // The driver stamps packets at receipt, before dispatching async callbacks.
    this.listenersByType = new Map();
    for (const type of BODY_RELAY_EVENTS) {
      const relay = (packet: Record<string, any>) => {
        if (this.driver !== driver) return;
        if (type === 'trace') {
          if (packet?.epoch != null && packet.epoch !== this.epoch) return;
        } else if (packet?.epoch !== this.epoch) {
          return;
        }
        if (type === 'serverInventory') this.invSeq = packet.seq ?? this.invSeq + 1;
        this.emit(type, packet);
      };
      driver.on(type, relay);
      this.listenersByType.set(type, relay);
    }
    await driver.connect(epoch);
  }
  setEpoch(epoch: any) { super.setEpoch(epoch); this.driver?.setEpoch(epoch); }
  setStopGeneration(gen: any,sampleAt=Date.now()) {
    this.stopGeneration=gen;this.stopSampleAt=sampleAt;this.driver?.setStopGeneration?.(gen,sampleAt);
  }
  setAutonomyPolicy(policy: any) { super.setAutonomyPolicy(policy);this.driver?.setAutonomyPolicy?.(policy); }
  waitForSpawn(epoch: any) { return this.driver.waitForSpawn(epoch); }
  async disconnect() {
    const driver = this.driver;
    if (!driver) return;
    for (const [type,fn] of this.listenersByType ?? []) driver.off(type,fn);
    this.driver = null; await driver.disconnect();
  }
  stopControls() { return this.driver.stopControls(); }
  releaseControlKeys(opts: any) { return this.driver?.releaseControlKeys?.(opts); }
  telemetry() { return this.driver?.telemetry?.() ?? null; }
  tacticalFrame() { return this.driver?.tacticalFrame?.() ?? null; }
  readinessState() { return this.driver?.readinessState?.() ?? 'offline'; }
  snapshot() { return this.driver.snapshot(); }
  dimension() { return this.driver?.dimension?.() ?? this.snapshot().dimension; }
  get usesNavigationEngine() { return this.driver?.usesNavigationEngine ?? false; }
  terrain() { return this.driver?.terrain?.() ?? super.terrain(); }
  workPose() { return this.driver?.workPose?.() ?? super.workPose(); }
  hasActiveHazard(hazard: any) { return this.driver?.hasActiveHazard?.(hazard) ?? false; }
  resampleReflex(intent: any,ctx: any) { return this.driver?.resampleReflex ? this.driver.resampleReflex(intent,ctx) : null; }
  reflexContext(id: any,args: any,ctx: any) { return this.driver?.reflexContext?.(id,args,ctx); }
  recordReflexOutcome(entry: any) { return this.driver?.recordReflexOutcome?.(entry); }
  recordForegroundAnchor(opts: any) { return this.driver?.recordForegroundAnchor?.(opts); }
  navigate(goal: any,routeSpec: any,ctx: any) { return this.driver.navigate(goal,routeSpec,ctx); }
  probeNavigation(goalSet: any,routeSpec: any,ctx: any) { return this.driver.probeNavigation(goalSet,routeSpec,ctx); }
  blockAt(pos: any) { return this.driver.blockAt(pos); }
  observedBlock(pos: any) { return this.driver.observedBlock(pos); }
  isPassable(pos: any) { return this.driver.isPassable?.(pos) ?? super.isPassable(pos); }
  blocksSight(pos: any) { return this.driver.blocksSight?.(pos) ?? super.blocksSight(pos); }
  authoritativeCount(name: any, lastSlot = 45) { return this.driver.authoritativeCount?.(name, lastSlot) ?? super.authoritativeCount(name, lastSlot); }
  authoritativeInventorySeq() { return this.driver.authoritativeInventorySeq?.() ?? super.authoritativeInventorySeq(); }
  slotSnapshot() { return this.driver?.slotSnapshot ? this.driver.slotSnapshot() : super.slotSnapshot(); }
  isFullBlock(name: any) { return this.driver.isFullBlock(name); }
  knownContainers(radius: any, origin: any) { return this.driver?.knownContainers ? this.driver.knownContainers(radius, origin) : super.knownContainers(radius, origin); }
  bedWorks() { return this.driver?.bedWorks ? this.driver.bedWorks() : super.bedWorks(); }
  express(kind: any, opts: any) { return this.driver?.express ? this.driver.express(kind, opts) : super.express(kind, opts); }
  preparePlacement(packet: any,ctx: any) { return this.driver.preparePlacement?.(packet,ctx); }
  prepareJumpPlacement(op: any,hit: any) { return this.driver.prepareJumpPlacement?.(op,hit); }
  placementInput(packet: any,ctx: any) { return this.driver.placementInput(packet,ctx); }
  sendPlacement(packet: any,ctx: any) { return this.driver.sendPlacement(packet,ctx); }
  nearbyEntities(radius: any, origin: any = null, username?: any) {return this.driver.nearbyEntities(radius, origin, username);}
  trackPlayer(player: any) {return this.driver.trackPlayer(player);}
  lookAt(point: any,ctx: any) {return this.driver.lookAt(point,ctx);}
  get excludedDropIds() {return this.driver?.session?.excludedDropIds;}
  droppedItems(radius: any, origin = null) {return this.driver.droppedItems(radius, origin);}
  findBlocks(opts: any) { return this.driver.findBlocks(opts); }
  findBlocksAsync(opts: any,ctx: any) { return this.driver.findBlocksAsync(opts,ctx); }
  observeBlocks(opts: any,ctx: any) {
    return typeof this.driver?.observeBlocks === 'function'
      ? this.driver.observeBlocks(opts, ctx)
      : super.observeBlocks(opts, ctx);
  }
  observeBox(opts: any,ctx: any) {
    return typeof this.driver?.observeBox === 'function'
      ? this.driver.observeBox(opts, ctx)
      : super.observeBox(opts, ctx);
  }
  findRecipes(opts: any) { return this.driver.findRecipes?.(opts) ?? []; }
  inspectWindow() { return this.driver.v5InspectWindow(); }
  worldQuery() { return this.driver?.worldQuery ?? null; }
  worldSnapshot(scope: any) {
    const snap = this.driver.worldSnapshot(scope);
    const mem = this.driver?.session?.navigationMemory;
    if (!mem?.pendingDoors?.size || !snap?.readCell) return snap;
    return {
      ...snap,
      readCell: (pos: any) => {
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
  toolSnapshot(scope: any) { return this.driver.toolSnapshot(scope); }
  threatSample() { return this.driver.threatSample(); }
  wait(opts: any,ctx: any) { return this.driver.v5Wait(opts,ctx); }
  look(opts: any,ctx: any) { return this.driver.v5Look(opts,ctx); }
  control(opts: any,ctx: any) { return this.driver.v5Control(opts,ctx); }
  move(opts: any,ctx: any) { return this.driver.v5Move(opts,ctx); }
  equipItem(opts: any,ctx: any) { return this.driver.equipItem(opts,ctx); }
  use(opts: any,ctx: any) { return this.driver.v5Use(opts,ctx); }
  attackEntity(opts: any,ctx: any) { return this.driver.attackEntity(opts,ctx); }
  drop(opts: any,ctx: any) { return this.driver.v5Drop(opts,ctx); }
  window(opts: any,ctx: any) { return this.driver.v5Window(opts,ctx); }
  chat(line: any) { return this.driver.chat(line); }
  digAt(opts: any,ctx: any) {
    return this.driver.digAt(opts,ctx,(pos: any) => { ctx.guard(); this.authorize('dig',pos); },this.verifier);
  }
}
