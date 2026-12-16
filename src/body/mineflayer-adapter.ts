import {
  BODY_RELAY_EVENTS,
  BodyPort,
  type BodyCapabilityContext,
  type BodyDriverLike,
  type BodyPortOptions,
  type BodyReflexIntentLike,
  type BodyWorldSnapshotLike,
  type Point3D,
} from './body-port-base.js';
import { ContractError, ERROR_CODES as E } from '../contracts/index.js';
import type { UnknownRecord } from './protocol/types.js';
import { asNumber } from './protocol/types.js';

export interface MineflayerAdapterOptions extends BodyPortOptions {
  createDriver?: (profile: string) => BodyDriverLike;
}

// The factory binds a local profile to a driver. Raw bots never leave the driver.
// serverBlock must originate from an inbound block-state packet, not Mineflayer's blockUpdate.
export class MineflayerAdapter extends BodyPort {
  declare createDriver: ((profile: string) => BodyDriverLike) | undefined;
  declare listenersByType: Map<string, (packet: UnknownRecord) => void> | null;

  constructor({ createDriver, ...options }: MineflayerAdapterOptions = {}) {
    super(options);
    this.createDriver = createDriver;
  }

  private requireDriver(): BodyDriverLike {
    if (!this.driver) throw new ContractError(E.NOT_CONNECTED, 'No active Mineflayer driver.');
    return this.driver;
  }

  async connect(profile = '', epoch = 0) {
    if (!this.createDriver) throw new ContractError(E.NOT_CONNECTED, 'No Mineflayer driver configured for ' + profile);
    this.profile = profile;
    this.setEpoch(epoch);
    const driver = this.driver = this.createDriver(profile);
    driver.bindNavigation?.(this);
    driver.setAutonomyPolicy?.({ autoDefend: this.autoDefend ?? true, fallWaterReflex: this.fallWaterReflex });
    if (this.stopGeneration != null) driver.setStopGeneration?.(this.stopGeneration, this.stopSampleAt ?? undefined);
    // The driver stamps packets at receipt, before dispatching async callbacks.
    this.listenersByType = new Map();
    for (const type of BODY_RELAY_EVENTS) {
      const relay = (packet: UnknownRecord) => {
        if (this.driver !== driver) return;
        if (type === 'trace') {
          if (packet?.epoch != null && packet.epoch !== this.epoch) return;
        } else if (packet?.epoch !== this.epoch) {
          return;
        }
        if (type === 'serverInventory') this.invSeq = asNumber(packet.seq) ?? this.invSeq + 1;
        this.emit(type, packet);
      };
      driver.on(type, relay);
      this.listenersByType.set(type, relay);
    }
    await driver.connect(epoch);
  }
  setEpoch(epoch: number) { super.setEpoch(epoch); this.driver?.setEpoch(epoch); }
  setStopGeneration(gen: number, sampleAt = Date.now()) {
    this.stopGeneration = gen;
    this.stopSampleAt = sampleAt;
    this.driver?.setStopGeneration?.(gen, sampleAt);
  }
  setAutonomyPolicy(policy: { autoDefend?: boolean; fallWaterReflex?: boolean } = {}) {
    super.setAutonomyPolicy(policy);
    this.driver?.setAutonomyPolicy?.(policy);
  }
  waitForSpawn(epoch?: number) { return this.requireDriver().waitForSpawn(epoch); }
  async disconnect() {
    const driver = this.driver;
    if (!driver) return;
    for (const [type, fn] of this.listenersByType ?? []) driver.off(type, fn);
    this.driver = null;
    await driver.disconnect();
  }
  stopControls() { return this.requireDriver().stopControls(); }
  releaseControlKeys(opts?: unknown) { return this.driver?.releaseControlKeys?.(opts); }
  telemetry() { return this.driver?.telemetry?.() ?? null; }
  getWorldFingerprint() { return this.driver?.getWorldFingerprint?.() ?? null; }
  getWorldIdentity() { return this.driver?.getWorldIdentity?.() ?? null; }
  tacticalFrame() { return this.driver?.tacticalFrame?.() ?? null; }
  readinessState() { return this.driver?.readinessState?.() ?? 'offline'; }
  snapshot() { return this.requireDriver().snapshot(); }
  dimension() { return this.driver?.dimension?.() ?? this.snapshot().dimension; }
  get usesNavigationEngine() { return this.driver?.usesNavigationEngine ?? false; }
  terrain() { return this.driver?.terrain?.() ?? super.terrain(); }
  workPose() { return this.driver?.workPose?.() ?? super.workPose(); }
  hasActiveHazard(hazard?: unknown) { return this.driver?.hasActiveHazard?.(hazard) ?? false; }
  canPreemptCombatTarget(intent: UnknownRecord) { return this.driver?.canPreemptCombatTarget?.(intent) ?? { allowed: true }; }
  resampleReflex(intent?: BodyReflexIntentLike, ctx?: UnknownRecord) {
    return this.driver?.resampleReflex ? this.driver.resampleReflex(intent, ctx) : null;
  }
  reflexContext(id: string, args: unknown, ctx?: BodyCapabilityContext) { return this.driver?.reflexContext?.(id, args, ctx); }
  recordReflexOutcome(entry: UnknownRecord): UnknownRecord | null { return this.driver?.recordReflexOutcome?.(entry) ?? null; }
  recordForegroundAnchor(opts?: unknown) { return this.driver?.recordForegroundAnchor?.(opts); }
  navigate(goal: unknown, routeSpec: unknown, ctx: UnknownRecord) { return this.requireDriver().navigate(goal, routeSpec, ctx) as ReturnType<BodyPort['navigate']>; }
  probeNavigation(goalSet: unknown, routeSpec: unknown, ctx: unknown) { return this.requireDriver().probeNavigation(goalSet, routeSpec, ctx); }
  blockAt(pos: Point3D) { return this.requireDriver().blockAt(pos); }
  observedBlock(pos: Point3D) { return this.requireDriver().observedBlock(pos); }
  isPassable(pos: Point3D) { return this.driver?.isPassable?.(pos) ?? super.isPassable(pos); }
  blocksSight(pos: Point3D) { return this.driver?.blocksSight?.(pos) ?? super.blocksSight(pos); }
  authoritativeCount(name: string, lastSlot = 45) { return this.driver?.authoritativeCount?.(name, lastSlot) ?? super.authoritativeCount(name, lastSlot); }
  authoritativeInventorySeq() { return this.driver?.authoritativeInventorySeq?.() ?? super.authoritativeInventorySeq(); }
  slotSnapshot(opts?: UnknownRecord) { return this.driver?.slotSnapshot ? this.driver.slotSnapshot(opts) : super.slotSnapshot(opts); }
  isFullBlock(name: string) { return this.requireDriver().isFullBlock(name); }
  knownContainers(radius?: number, origin?: Point3D | null) {
    return this.driver?.knownContainers ? this.driver.knownContainers(radius, origin) : super.knownContainers(radius, origin);
  }
  bedWorks() { return this.driver?.bedWorks ? this.driver.bedWorks() : super.bedWorks(); }
  express(kind: string, opts?: UnknownRecord) { return this.driver?.express ? this.driver.express(kind, opts) : super.express(kind, opts); }
  preparePlacement(packet: UnknownRecord, ctx: unknown) { return this.driver?.preparePlacement?.(packet, ctx); }
  prepareJumpPlacement(op: unknown, hit: unknown) { return this.driver?.prepareJumpPlacement?.(op, hit); }
  placementInput(packet: UnknownRecord, ctx: unknown) { return this.requireDriver().placementInput(packet, ctx); }
  sendPlacement(packet: UnknownRecord, ctx: unknown) { return this.requireDriver().sendPlacement(packet, ctx); }
  nearbyEntities(radius?: number, origin: Point3D | null = null, username?: string) {
    return this.requireDriver().nearbyEntities(radius, origin, username);
  }
  listOnlinePlayers() { return this.driver?.listOnlinePlayers?.() ?? []; }
  trackPlayer(player: unknown) { return this.requireDriver().trackPlayer(player); }
  lookAt(point: Point3D, ctx: unknown) { return this.requireDriver().lookAt(point, ctx); }
  get excludedDropIds() { return this.driver?.session?.excludedDropIds; }
  droppedItems(radius: number, origin: Point3D | null = null) { return this.requireDriver().droppedItems(radius, origin); }
  findBlocks(opts: UnknownRecord) { return this.requireDriver().findBlocks(opts); }
  findBlocksAsync(opts: UnknownRecord, ctx?: unknown) { return this.requireDriver().findBlocksAsync(opts, ctx); }
  observeBlocks(opts: { positions: Point3D[]; includeProps?: boolean }, ctx?: { guard?: () => void }) {
    return typeof this.driver?.observeBlocks === 'function'
      ? this.driver.observeBlocks(opts, ctx)
      : super.observeBlocks(opts, ctx);
  }
  observeBox(opts: { min: Point3D; max: Point3D; includeProps?: boolean }, ctx?: { guard?: () => void }) {
    return typeof this.driver?.observeBox === 'function'
      ? this.driver.observeBox(opts, ctx)
      : super.observeBox(opts, ctx);
  }
  findRecipes(opts: UnknownRecord) { return this.driver?.findRecipes?.(opts) ?? []; }
  inspectWindow() { return this.requireDriver().v5InspectWindow(); }
  worldQuery() { return this.driver?.worldQuery ?? null; }
  worldSnapshot(scope?: UnknownRecord): BodyWorldSnapshotLike {
    const snap = this.requireDriver().worldSnapshot(scope);
    const mem = this.driver?.session?.navigationMemory;
    if (!mem?.pendingDoors?.size || !snap?.readCell) return snap;
    return {
      ...snap,
      readCell: (pos: Point3D | null | undefined) => {
        const res = snap.readCell(pos);
        if (res?.state !== 'known' || !res.pos) return res;
        const k = [res.pos.x, res.pos.y, res.pos.z].join(',');
        const scopeOk = (mem.epoch == null || mem.epoch === snap.scope?.epoch) &&
          (mem.dimension == null || mem.dimension === snap.scope?.dimension);
        if (scopeOk && mem.pendingDoors?.has(k)) {
          return { ...res, state: 'uncertain', status: 'uncertain', uncertain: true };
        }
        return res;
      },
    };
  }
  toolSnapshot(scope?: UnknownRecord) { return this.requireDriver().toolSnapshot(scope); }
  threatSample() { return this.requireDriver().threatSample(); }
  wait(opts: UnknownRecord, ctx: unknown) { return this.requireDriver().v5Wait(opts, ctx); }
  look(opts: UnknownRecord, ctx: unknown) { return this.requireDriver().v5Look(opts, ctx); }
  control(opts: UnknownRecord, ctx: unknown) { return this.requireDriver().v5Control(opts, ctx); }
  move(opts: UnknownRecord, ctx: unknown) { return this.requireDriver().v5Move(opts, ctx); }
  equipItem(opts: UnknownRecord, ctx: unknown) { return this.requireDriver().equipItem(opts, ctx); }
  use(opts: UnknownRecord, ctx: unknown) { return this.requireDriver().v5Use(opts, ctx); }
  attackEntity(opts: UnknownRecord, ctx: unknown) { return this.requireDriver().attackEntity(opts, ctx); }
  drop(opts: UnknownRecord, ctx: unknown) { return this.requireDriver().v5Drop(opts, ctx); }
  window(opts: UnknownRecord, ctx: unknown) { return this.requireDriver().v5Window(opts, ctx); }
  chat(line: string) { return this.requireDriver().chat(line); }
  digAt(opts: Point3D, ctx: BodyCapabilityContext) {
    return this.requireDriver().digAt(opts, ctx, (pos: Point3D) => { ctx.guard(); this.authorize('dig', pos); }, this.verifier);
  }
}
