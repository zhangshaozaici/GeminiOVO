import { EventEmitter } from 'node:events';
import { BlockWritePolicy, isHostileEntity, isNonCombatEntity, isPlayerEntity } from '../policy/index.js';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX, validateCapabilityArgs } from '../contracts/index.js';
import { scanAround } from './scan-around.js';
import { PlacementVerifier } from './placement-verifier.js';
import { Goals, NavigationEngine, TerrainView, WorldGeometry } from './navigation/index.js';
import { cell, distance } from './navigation/terrain.js';
import { UnreachableTargetCache } from './combat/targeting.js';
import { resolveAttackCooldownMs } from './combat/melee.js';
import { buildThreatSample, buildToolSnapshot, isRangedThreatEntity } from './world-query/index.js';
import { AUTONOMY_TIERS } from './autonomy-stack.js';

const unavailable = (name: any): any => { throw new ContractError(E.NOT_CONNECTED, 'Body port not connected: ' + name); };
export class BodyPort extends EventEmitter {
  declare blockPolicy: BlockWritePolicy;
  declare navigationMode: any;
  declare autoDefend: boolean;
  declare fallWaterReflex: boolean;
  declare verifier: PlacementVerifier;
  declare unreachableCache: UnreachableTargetCache;
  declare epoch: number;
  declare stopGeneration: number;
  declare stopSampleAt: number | null;
  declare invSeq: number;
  declare driver: any;
  declare profile: any;
  declare view: any;
  declare fallWaterAuthority: any;
  declare autonomyAuthority: any;
  declare lastFallWaterReport: any;
  declare navigationMemory: any;
  declare predictions: any;
  declare clearRay: any;
  declare blockProperties: any;
  declare _activeHold: any;

  constructor({ blockPolicy = new BlockWritePolicy(), confirmationTimeoutMs, digConfirmTimeoutMs, navigationMode }: Record<string, any> = {}) {
    super();
    this.blockPolicy = blockPolicy;
    this.navigationMode = navigationMode;
    this.autoDefend=true;
    this.fallWaterReflex = false;
    this.verifier = new PlacementVerifier(this, { timeoutMs: confirmationTimeoutMs, digConfirmTimeoutMs });
    this.unreachableCache = new UnreachableTargetCache();
    this.epoch = 0;
    this.stopGeneration = 0;
    this.stopSampleAt = null;
    this.invSeq = 0;
  }
  setEpoch(epoch: any) { this.epoch = epoch; this.unreachableCache?.clear(); this.emit('epoch', epoch); }
  readinessState() { return this.driver?.readinessState?.() ?? 'ready/available'; }
  setStopGeneration(gen: any, sampleAt = Date.now()) {
    if (!Number.isSafeInteger(gen) || gen < this.stopGeneration) return;
    this.stopGeneration = gen;
    this.stopSampleAt = sampleAt;
  }
  setAutonomyPolicy({ autoDefend, fallWaterReflex = false }: Record<string, any> = {}) {
    this.autoDefend = autoDefend !== false;
    this.fallWaterReflex = fallWaterReflex === true;
  }
  // Local host only. Share the actual BodySlot, never a second "idle" lock.
  bindFallWaterArbiter(arbiter: any, stopLatch: any, { onPreempt = null, onRelease = null }: Record<string, any> = {}) {
    if (arbiter?.body !== this || typeof stopLatch?.halted !== 'boolean')
      throw new ContractError(E.BAD_ARGUMENT, 'Fall-water requires this body’s arbiter and host stop latch.');
    if (onPreempt !== undefined && onPreempt !== null && typeof onPreempt !== 'function') {
      throw new ContractError(E.BAD_ARGUMENT, 'Fall-water onPreempt must be a function when provided.');
    }
    if (onRelease !== undefined && onRelease !== null && typeof onRelease !== 'function') {
      throw new ContractError(E.BAD_ARGUMENT, 'Fall-water onRelease must be a function when provided.');
    }
    this.fallWaterAuthority = { arbiter, stopLatch, onPreempt: onPreempt ?? null, onRelease: onRelease ?? null };
  }
  requestFallWaterPreempt(context: Record<string, any> = {}) {
    const authority = this.fallWaterAuthority;
    if (!authority) return false;
    const { arbiter, stopLatch, onPreempt } = authority;
    if (
      typeof onPreempt !== 'function' ||
      arbiter?.body !== this ||
      !this.fallWaterReflex ||
      stopLatch?.halted ||
      arbiter?.dirty ||
      !arbiter?.lease ||
      !arbiter.canPreempt?.(AUTONOMY_TIERS.VITAL_ESCAPE)
    ) {
      return false;
    }
    const res = onPreempt(context);
    return res === undefined ? true : res;
  }
  bindAutonomyStack(stack: any, stopLatch = null, { arbiter = null, isForegroundActive = null }: Record<string, any> = {}) {
    this.autonomyAuthority = stack ? { stack, stopLatch, arbiter, isForegroundActive } : null;
    this.driver?.setAutonomyStack?.(stack, stopLatch, { arbiter, isForegroundActive });
  }
  tryAcquireFallWaterLease({ epoch, stopGeneration, targetCells = null, cells = null, cell: targetCell = null }: Record<string, any> = {}) {
    const authority = this.fallWaterAuthority;
    if (!authority) return null;
    const { arbiter, stopLatch } = authority;
    const explicitCells = targetCells ?? cells ?? (targetCell ? [targetCell] : null);
    const hasUncertainBasin = () => {
      if (!this.verifier.uncertainCells.size) return false;
      if (Array.isArray(explicitCells)) {
        return explicitCells.some(p =>
          this.verifier.uncertainCells.has([Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)].join(','))
        );
      }
      let snapPos = null;
      try { snapPos = this.snapshot?.()?.pos ?? null; } catch { snapPos = null; }
      if (!snapPos) return true;
      const px = Math.floor(snapPos.x), py = Math.floor(snapPos.y), pz = Math.floor(snapPos.z);
      for (const k of this.verifier.uncertainCells) {
        const [cx, cy, cz] = k.split(',').map(Number);
        if (Math.abs(cx - px) <= 1 && Math.abs(cz - pz) <= 1 && cy <= py + 1) return true;
      }
      return false;
    };
    const allowed = () => this.fallWaterAuthority === authority && arbiter.body === this &&
      this.fallWaterReflex && !hasUncertainBasin() &&
      this.epoch === epoch && !stopLatch.halted && this.stopGeneration === stopGeneration &&
      stopLatch.stopGeneration === stopGeneration && !arbiter.dirty;
    if (!allowed() || arbiter.lease || arbiter.revoking ||
        (arbiter.pausedLease && !arbiter.canPreempt?.(AUTONOMY_TIERS.VITAL_ESCAPE))) return null;
    const lease = arbiter.acquire('fall-water', epoch, AUTONOMY_TIERS.VITAL_ESCAPE,
      { nonPreemptible: true, action: 'fall-water' });
    let released = false;
    return {
      signal: lease.signal,
      guard: () => {
        lease.guard();
        if (!allowed()) throw new ContractError(E.INTERRUPTED, 'Fall-water authority changed.');
      },
      release: (report: any) => {
        if (released) return;
        released = true;
        if (report?.effects === FX.UNKNOWN && arbiter.body === this) arbiter.dirty = true;
        arbiter.release(lease);
        if (report) {
          this.lastFallWaterReport = report;
          this.emit('fallWater', report);
        }
        if (typeof authority.onRelease === 'function') {
          authority.onRelease(report);
        } else if (arbiter.pausedLease && !arbiter.lease && !arbiter.revoking) {
          arbiter.resume(arbiter.pausedLease);
        }
      },
    };
  }
  hasActiveHazard(_hazard?: any) { return false; }
  resampleReflex(intent?: any, _ctx?: any) {
    if (intent?.targetId != null && typeof this.nearbyEntities === 'function') {
      let entities;
      try { entities = this.nearbyEntities(32); } catch { entities = null; }
      if (Array.isArray(entities)) {
        const live = entities.find(e => e?.id === intent.targetId);
        if (!live) return null;
        if (live.pos && intent.args?.awayFrom !== undefined) {
          return {
            ...intent,
            args: {
              ...intent.args,
              awayFrom: { ...live.pos },
            },
          };
        }
      }
    }
    return intent ?? null;
  }
  recordForegroundAnchor(_opts?: any) {}
  connect(profile: any, epoch: any) { return unavailable('connect'); }
  waitForSpawn(_epoch?: any) { return unavailable('spawn'); }
  disconnect() { return unavailable('disconnect'); }
  stopControls() { return unavailable('stopControls'); } // Return true only after all controls and callbacks are quiescent.
  releaseControlKeys(_opts?: any) {}
  telemetry() { return null; }
  tacticalFrame() { return null; }
  snapshot() { return unavailable('snapshot'); }
  dimension() { return this.snapshot().dimension; }
  blockAt(pos: any) { return unavailable('blockAt'); } // null means unloaded, never air.
  terrain() { return this.view ??= new TerrainView(this); }
  workPose() { return WorldGeometry.pose({position:this.snapshot().pos}); }
  observedBlock(pos: any): any { return null; }
  navigationHost(_ctx?: any) { return unavailable('navigationHost'); }
  navigate(goal: any,routeSpec: any,ctx: any) {
    return new NavigationEngine({...this.navigationHost(ctx),body:this,terrain:this.terrain(),verifier:this.verifier,memory:ctx.memory,
      worldProfile:this.profile,blockPolicy:this.blockPolicy,dimension:()=>this.dimension()}).run(
        ctx.leash && !goal.leash ? Goals.withLeash(goal,ctx.leash) : goal,routeSpec,ctx);
  }
  probeNavigation(goalSet: any,routeSpec: any,ctx: any) { return unavailable('probeNavigation'); }
  isPassable(pos: any) { return this.blockAt(pos) === 'air'; }
  blocksSight(pos: any) { return this.blockAt(pos) !== 'air'; }
  isFullBlock(name: any) { return unavailable('isFullBlock'); }
  count(block: any, lastSlot = 45) { return this.snapshot().inventory[block] ?? 0; }
  authoritativeCount(block: any, lastSlot = 45) { return this.count(block, lastSlot); }
  authoritativeInventorySeq() { return this.invSeq; }
  slotSnapshot() { return unavailable('slotSnapshot'); }
  authorize(action: any, pos: any) {
    const state = this.snapshot(), block = this.blockAt(pos);
    if (block === null) throw new ContractError(E.NO_PATH, 'Target chunk is not loaded.');
    this.blockPolicy.assertWrite({ action, pos, worldProfile: this.profile, dimension: state.dimension, isTargetEmpty: block === 'air' });
  }
  findBlocks(opts: any) { return unavailable('findBlocks'); }
  findBlocksAsync(opts: any, _ctx: any) { return Promise.resolve(this.findBlocks(opts)); }
  worldSnapshot(scope: Record<string, any> = {}) {
    const dim = this.dimension() ?? 'overworld';
    const resolvedScope = { epoch: this.epoch, dimension: dim, ...(scope && typeof scope === 'object' ? scope : {}) };
    const readCell = (pos: any) => {
      if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
        return { state: 'unloaded', status: 'unloaded', loaded: false, uncertain: false, block: null, name: null, stateId: null, pos: null };
      }
      const floored = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
      if (this.epoch !== resolvedScope.epoch || this.dimension() !== resolvedScope.dimension) {
        return { state: 'uncertain', status: 'uncertain', loaded: false, uncertain: true, reason: 'scope_stale', block: null, name: null, stateId: null, pos: floored };
      }
      const raw = this.blockAt(floored);
      const block = typeof raw === 'string' ? raw : (raw?.name ?? raw?.rawName ?? raw?.state ?? null);
      if (block === null) {
        return { state: 'unloaded', status: 'unloaded', loaded: false, uncertain: false, block: null, name: null, stateId: null, pos: floored };
      }
      const k = [floored.x, floored.y, floored.z].join(',');
      const doorUncertain = Boolean(
        this.navigationMemory?.pendingDoors?.has(k) &&
        (this.navigationMemory.epoch == null || this.navigationMemory.epoch === resolvedScope.epoch) &&
        (this.navigationMemory.dimension == null || this.navigationMemory.dimension === resolvedScope.dimension)
      );
      if (this.verifier?.uncertainCells?.has(k) || this.predictions?.has(k) || doorUncertain) {
        return { state: 'uncertain', status: 'uncertain', loaded: true, uncertain: true, block, name: block, stateId: null, pos: floored };
      }
      return { state: 'known', status: 'known', loaded: true, uncertain: false, block, name: block, stateId: null, pos: floored };
    };
    return { scope: resolvedScope, readCell, sectionRev: this._worldSectionRev() };
  }
  observeBlocks({ positions, includeProps = false }: Record<string, any>, ctx?: any) {
    ctx?.guard?.();
    const originCell = cell(this.workPose().feet);
    for (const p of positions) {
      if (distance(originCell, p) > 48) {
        throw new ContractError(E.BAD_ARGUMENT, 'Requested block position is beyond 48-block observation range.', {
          details: { wholeCallNotSent: true, pos: { x: p.x, y: p.y, z: p.z } },
        });
      }
    }
    const snap = this.worldSnapshot();
    const blocks = positions.map((p: any) => {
      const pos = { x: p.x, y: p.y, z: p.z };
      const r: any = snap.readCell(pos);
      if (r?.state === 'known') {
        if (includeProps) {
          const props = r.properties ?? this.blockProperties?.(pos) ?? {};
          return { pos, state: 'known', block: r.block, properties: props };
        }
        return { pos, state: 'known', block: r.block };
      }
      if (r?.state === 'unloaded') return { pos, state: 'unloaded' };
      return { pos, state: 'uncertain' };
    });
    return { epoch: snap.scope.epoch, dimension: snap.scope.dimension, blocks };
  }
  observeBox({ min, max, includeProps = false }: Record<string, any>, ctx?: any) {
    ctx?.guard?.();
    if (!min || !max || !['x', 'y', 'z'].every(k => Number.isSafeInteger(min[k]) && Number.isSafeInteger(max[k]))) {
      throw new ContractError(E.BAD_ARGUMENT, 'Box "min" and "max" must have integer x, y, z.', {
        details: { wholeCallNotSent: true },
      });
    }
    if (min.x > max.x || min.y > max.y || min.z > max.z) {
      throw new ContractError(E.BAD_ARGUMENT, 'Box "min" must be <= "max" on all axes.', {
        details: { wholeCallNotSent: true },
      });
    }
    const size = { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 };
    if (size.x * size.y * size.z < 1 || size.x * size.y * size.z > 4096) {
      throw new ContractError(E.BAD_ARGUMENT, 'Box volume must be in 1..4096 cells.', {
        details: { wholeCallNotSent: true },
      });
    }
    const originCell = cell(this.workPose().feet);
    const fx = Math.abs(min.x - originCell.x) >= Math.abs(max.x - originCell.x) ? min.x : max.x;
    const fy = Math.abs(min.y - originCell.y) >= Math.abs(max.y - originCell.y) ? min.y : max.y;
    const fz = Math.abs(min.z - originCell.z) >= Math.abs(max.z - originCell.z) ? min.z : max.z;
    if (Math.hypot(fx - originCell.x, fy - originCell.y, fz - originCell.z) > 48) {
      throw new ContractError(E.BAD_ARGUMENT, 'Requested box extends beyond 48-block observation range.', {
        details: { wholeCallNotSent: true, min: { ...min }, max: { ...max } },
      });
    }
    const snap = this.worldSnapshot();
    const palette: any[] = [];
    const paletteMap = new Map();
    const rle = [];
    let complete = true;
    const idxOf = (pos: any) => {
      const r: any = snap.readCell(pos);
      if (r?.state !== 'known') {
        complete = false;
        const sentinel = r?.state === 'uncertain' ? 'uncertain' : 'unloaded';
        const k = `\0${sentinel}`;
        let idx = paletteMap.get(k);
        if (idx === undefined) {
          idx = palette.length;
          palette.push(includeProps ? { block: sentinel, props: null } : sentinel);
          paletteMap.set(k, idx);
        }
        return idx;
      }
      if (!includeProps) {
        let idx = paletteMap.get(r.block);
        if (idx === undefined) {
          idx = palette.length;
          palette.push(r.block);
          paletteMap.set(r.block, idx);
        }
        return idx;
      }
      const props = r.properties ?? this.blockProperties?.(pos) ?? {};
      const propKeys = Object.keys(props).sort();
      const k = propKeys.length ? `${r.block}|${propKeys.map(p => `${p}=${props[p]}`).join(',')}` : r.block;
      let idx = paletteMap.get(k);
      if (idx === undefined) {
        idx = palette.length;
        palette.push({ block: r.block, props });
        paletteMap.set(k, idx);
      }
      return idx;
    };
    let lastIdx = -1, runLen = 0;
    for (let y = min.y; y <= max.y; y++) {
      for (let z = min.z; z <= max.z; z++) {
        for (let x = min.x; x <= max.x; x++) {
          const idx = idxOf({ x, y, z });
          if (idx === lastIdx) runLen++;
          else {
            if (runLen > 0) rle.push([lastIdx, runLen]);
            lastIdx = idx;
            runLen = 1;
          }
        }
      }
    }
    if (runLen > 0) rle.push([lastIdx, runLen]);
    return {
      epoch: snap.scope.epoch,
      dimension: snap.scope.dimension,
      min: { x: min.x, y: min.y, z: min.z },
      max: { x: max.x, y: max.y, z: max.z },
      size,
      palette,
      rle,
      complete,
    };
  }
  toolSnapshot(scope: Record<string, any> = {}) {
    const snap = this.snapshot();
    const mcData = this.terrain()?.data ?? null;
    const items: Array<Record<string, any>> = (Object.entries(snap.inventory ?? {}) as [string, any][])
      .filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count, slot: null, type: mcData?.itemsByName?.[name]?.id ?? null }));
    if (snap.equipment?.hand) {
      const held = items.find(i => i.name === snap.equipment.hand);
      if (held) held.slot = 36;
      else items.push({ name: snap.equipment.hand, count: 1, slot: 36, type: mcData?.itemsByName?.[snap.equipment.hand]?.id ?? null });
    }
    return buildToolSnapshot({
      scope,
      epoch: snap.epoch ?? this.epoch,
      dimension: snap.dimension ?? 'overworld',
      inventorySeq: this.authoritativeInventorySeq(),
      heldSlot: snap.equipment?.hand ? 36 : null,
      items,
      totals: snap.inventory,
      foodsByName: mcData?.foodsByName ?? {},
      mcData,
      foodLevel: snap.food ?? 20,
      entityEffects: snap.effects ?? [],
    });
  }
  _worldSectionRev() {
    const wqProp = (this as any).worldQuery;
    const wq = typeof wqProp === 'function' ? wqProp.call(this) : wqProp;
    return wq?.sectionRev ?? 0;
  }
  threatSample() {
    const snap = this.snapshot();
    const pose: any = this.workPose();
    const entities = this.nearbyEntities?.(24) ?? snap.nearby ?? [];
    const threats = entities.filter((e: any) => e && e.isValid !== false && !isPlayerEntity(e) && !isNonCombatEntity(e)).map((e: any) => {
      const dist = distance(e.pos, snap.pos);
      const visible = typeof this.clearRay === 'function'
        ? Boolean(this.clearRay(pose.eye, { x: e.pos.x, y: e.pos.y + 0.9, z: e.pos.z }))
        : true;
      return {
        id: e.id,
        spawnKey: e.uuid ? `${e.id}:${e.uuid}` : `${e.id}:${e.name ?? 'entity'}`,
        uuid: e.uuid ?? null,
        name: e.name,
        type: e.type,
        pos: e.pos,
        geometry: { distance: dist, centerDistance: dist, visible, reachDistance: dist },
        reachDistance: dist,
        hasLineOfSight: visible,
        lastDamageAt: null,
        fusing: Boolean(e.fusing || e.fuseActive || e.swelling || (Number.isFinite(e.fuse) && e.fuse > 0)),
        rangedLos: isRangedThreatEntity(e) && dist <= 24 && visible,
      };
    });
    const shieldRaised = Boolean(
      snap.shieldRaised ??
      snap.shield?.raised ??
      this.driver?.session?.shieldRaised ??
      (this._activeHold?.item === 'shield')
    );
    return buildThreatSample({
      scope: { epoch: snap.epoch ?? this.epoch, dimension: snap.dimension ?? 'overworld', sectionRev: this._worldSectionRev() },
      sampleAt: Date.now(),
      stopGeneration: this.stopGeneration ?? 0,
      pose,
      pos: snap.pos,
      hp: snap.health ?? 20,
      absorption: 0,
      food: snap.food ?? 20,
      equipment: snap.equipment ?? {},
      shield: { equipped: snap.equipment?.offhand === 'shield', raised: shieldRaised },
      weapon: { name: snap.equipment?.hand ?? null, slot: snap.equipment?.hand ? 36 : null, cooldownMs: resolveAttackCooldownMs(snap.equipment?.hand), attackSpeedAttr: null },
      damageWindow: { windowMs: 10_000, totalLoss: 0, lastDamageAt: null, events: [] },
      threats,
      rawEntities: entities,
    });
  }
  findRecipes(_opts: any, _ctx?: any): any[] { return []; }
  inspectWindow() { return unavailable('inspectWindow'); }
  wait(opts: any, ctx: any) { return unavailable('wait'); }
  look(opts: any, ctx: any) { return unavailable('look'); }
  control(opts: any, ctx: any) { return unavailable('control'); }
  move(opts: any, ctx: any) { return unavailable('move'); }
  equipItem(opts: any, ctx: any) { return unavailable('equipItem'); }
  use(opts: any, ctx: any) { return unavailable('use'); }
  digAt(opts: any, ctx: any) { return unavailable('digAt'); }
  attackEntity(opts: any, ctx: any) { return unavailable('attackEntity'); }
  drop(opts: any, ctx: any) { return unavailable('drop'); }
  window(opts: any, ctx: any) { return unavailable('window'); }
  preparePlacement(packet: any, ctx: any) { return unavailable('preparePlacement'); }
  placementInput(packet: any, ctx: any) { return unavailable('placementInput'); }
  sendPlacement(packet: any, ctx: any) { return unavailable('sendPlacement'); }
  nearbyEntities(radius: any, origin?: any, username?: any) { return unavailable('nearbyEntities'); }
  knownContainers(_radius?: any, _origin?: any): any[] { return []; }
  bedWorks() {
    try {
      const dim = this.dimension?.();
      if (typeof dim === 'string' && dim.length > 0) {
        return dim === 'overworld' || dim === 'minecraft:overworld';
      }
    } catch {}
    return true;
  }
  express(_kind: any, _opts = {}) { return false; }
  lookAt(point: any, ctx: any) { return unavailable('lookAt'); }
  droppedItems(radius: any, origin?: any) { return unavailable('droppedItems'); }
  chat(line: any) { return unavailable('chat'); }

  execute(id: any, raw: any, ctx: any) {
    // The daemon owns receipts for its leased reflex, including failures that
    // occur before entering the body. Standalone reflex callers use this sink.
    if (!ctx.isReflex || ctx.jobId==='reflex' && ctx.action===id) return this.#execute(id,raw,ctx);
    const meta=(this as any).reflexContext?.(id,raw,ctx);
    const scope={...meta,id,args:raw,epoch:ctx.epoch??this.epoch,
      stopGeneration:ctx.stopGeneration??this.stopGeneration,
      hazard:ctx.reflexHazard??meta?.hazard,targetId:ctx.targetId??meta?.targetId};
    const success=(result: any)=>{(this as any).recordReflexOutcome?.({...scope,result});return result;};
    const failure=(error: any)=>{
      try {(this as any).recordReflexOutcome?.({...scope,error,threw:true});} finally {throw error;}
    };
    let result;
    try {result=this.#execute(id,raw,ctx);} catch (error) {return failure(error);}
    return typeof result?.then==='function' ? Promise.resolve(result).then(success,failure) : success(result);
  }

  #execute(id: any, raw: any, ctx: any) {
    const a: any = validateCapabilityArgs(id, raw);
    ctx.guard();
    if ((this as any).excludedDropIds && !ctx.excludedEntityIds) ctx = { ...ctx, excludedEntityIds: (this as any).excludedDropIds };
    switch (id) {
      case 'mc.observe': {
        if (a.what === 'state') return { ...this.snapshot(), activeJob: ctx.jobId };
        if (a.what === 'blocks') {
          return this.observeBlocks({
            positions: a.positions,
            ...(a.includeProps !== undefined && { includeProps: a.includeProps }),
          }, ctx);
        }
        if (a.what === 'box') {
          return this.observeBox({
            min: a.min,
            max: a.max,
            ...(a.includeProps !== undefined && { includeProps: a.includeProps }),
          }, ctx);
        }
        if (a.what === 'scan') return scanAround(this, { radius: a.radius });
        if (a.what === 'window') return this.inspectWindow();
        if (a.what === 'containers') {
          const res = this.knownContainers(a.radius, a.origin);
          return Array.isArray(res) ? { containers: res } : (res ?? { containers: [] });
        }
        throw new ContractError(E.BAD_ARGUMENT, `Unsupported observe view "${a.what}".`);
      }
      case 'mc.find': {
        if (a.kind === 'blocks') {
          return this.findBlocksAsync({
            ...(a.name !== undefined && { block: a.name, name: a.name }),
            ...(a.names !== undefined && { names: a.names }),
            radius: a.radius,
            limit: a.limit,
            exposedOnly: a.exposedOnly,
            ...(a.yMin !== undefined && { yMin: a.yMin }),
            ...(a.yMax !== undefined && { yMax: a.yMax }),
            ...(a.origin !== undefined && { origin: a.origin }),
            ...(a.props !== undefined && { props: a.props }),
            ...(a.cluster !== undefined && { cluster: a.cluster }),
          }, ctx);
        }
        if (a.kind === 'entities') {
          const origin = a.origin ?? this.workPose().feet;
          const defs = this.terrain()?.data?.entitiesByName;
          const catOf = (e: any) => e.category ?? (isPlayerEntity(e) ? 'player' : isHostileEntity(e, defs) ? 'hostile' : 'passive');
          const entities = (this.nearbyEntities(a.radius, a.origin, a.username) ?? [])
            .filter((e: any) => e && !e.item && e.name !== 'item' && (!a.name || e.name === a.name) && (!a.category || catOf(e) === a.category))
            .filter((e: any) => a.username === undefined || e.username === a.username || e.name === a.username)
            .filter((e: any) => (e.pos ? distance(e.pos, origin) <= a.radius : (e.distance === undefined || e.distance <= a.radius)))
            .map((e: any) => {
              const dist = e.pos ? Number(distance(e.pos, origin).toFixed(2)) : e.distance;
              const category = catOf(e);
              return { ...e, category, ...(dist !== undefined && { distance: dist }) };
            });
          entities.sort((x: any, y: any) => ((x.distance ?? 0) - (y.distance ?? 0)) || ((x.id ?? 0) - (y.id ?? 0)));
          return entities.slice(0, a.limit);
        }
        if (a.kind === 'drops') {
          const origin = a.origin ?? this.workPose().feet;
          const seen = new Set();
          const drops = [];
          for (const d of this.droppedItems(a.radius, a.origin) ?? []) {
            if (!d || (a.name && d.item !== a.name)) continue;
            if (d.id != null) {
              if (seen.has(d.id)) continue;
              seen.add(d.id);
            }
            if (d.pos ? distance(d.pos, origin) > a.radius : (d.distance !== undefined && d.distance > a.radius)) continue;
            const dist = d.pos ? Number(distance(d.pos, origin).toFixed(2)) : d.distance;
            drops.push({ ...d, ...(dist !== undefined && { distance: dist }) });
          }
          drops.sort((x, y) => ((x.distance ?? 0) - (y.distance ?? 0)) || ((x.id ?? 0) - (y.id ?? 0)));
          return drops.slice(0, a.limit);
        }
        if (a.kind === 'recipes') {
          return { recipes: this.findRecipes({ name: a.name, limit: a.limit, useTable: a.useTable }, ctx) };
        }
        throw new ContractError(E.BAD_ARGUMENT, `Unsupported find kind "${a.kind}".`);
      }
      case 'mc.wait': return this.wait(a, ctx);
      case 'mc.look': return this.look(a, ctx);
      case 'mc.control': return this.control(a, ctx);
      case 'mc.move': return this.move(a, ctx);
      case 'mc.equip': return this.equipItem(a, ctx);
      case 'mc.use': {
        if (ctx.isReflex && a.via === 'held' && a.held) {
          const destination = a.hand === 'off' ? 'off-hand' : 'hand';
          return Promise.resolve(this.equipItem({ item: a.held, destination }, ctx)).then(eq => {
            if (!eq?.equipped) return eq;
            return this.use(a, ctx);
          });
        }
        return this.use(a, ctx);
      }
      case 'mc.dig': return this.digAt(a.pos, {
        ...ctx,
        requireDrops: a.requireDrops,
        ...(a.expectedBlock !== undefined && { expectedBlock: a.expectedBlock }),
        ...(a.collect !== undefined && { collect: a.collect }),
        ...(a.autoApproach !== undefined && { autoApproach: a.autoApproach }),
        timeoutMs: a.timeoutMs,
      });
      case 'mc.attack': return this.attackEntity(a, ctx);
      case 'mc.drop': return this.drop(a, ctx);
      case 'mc.window': return this.window(a, ctx);
      default:
        throw new ContractError(E.API_UNKNOWN, `Unknown capability "${id}".`);
    }
  }
}
