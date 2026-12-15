import mineflayer from 'mineflayer';
import { ERROR_CODES as E, TARGET_MC_VERSION } from '../../contracts/index.js';
import { canWriteClientPacket, writeClientPacket } from '../protocol/protocol-adapter.js';
import { createDig763Plugin } from '../protocol/dig-763.js';
import { TripMemory, createGuardedPhysicsPlugin } from '../navigation/index.js';
import { ANCHOR_KINDS, type AutonomyStack, type StopLatch } from '../autonomy-stack.js';
import { MineflayerFallWater } from '../reflex/mineflayer-fall-water.js';
import { DamageWindowTracker } from '../world-query/index.js';
import { abortable, check, damageKinds, dispatchInput, error, interrupted, vec } from '../world/driver-helpers.js';
import type {
  DriverArbiterLike,
  DriverNavigationPortLike,
  DriverSession,
  DriverSessionGate,
  MineflayerDriverHost,
} from '../driver-types.js';
import {
  asFiniteNumber,
  asRecord,
  asString,
  type ConnectedMineflayerBotLike,
  type MineflayerBotLike,
  type OperationContextLike,
  type UnknownRecord,
} from '../protocol/types.js';
import type { DispatchContextLike } from '../world/types.js';

export interface DriverSessionHost extends MineflayerDriverHost {
  readonly _sharedSubchunkCache: { clear(): void };
  readonly eventBridge: {
    resetSessionState(raw: DriverSession | UnknownRecord | null, mode?: string, opts?: { dimension?: string | null }): DriverSession | null;
    bind(s: DriverSession, bot: MineflayerBotLike): void;
  };
  setEpoch(epoch: number): void;
  disconnect(): Promise<void>;
  readinessState(): string;
}

export const DEFAULT_CREATE_BOT_IMPL = mineflayer.createBot;

function dispatchOp<R>(op: OperationContextLike, send: () => R): R {
  if (typeof op.guard !== 'function') throw new TypeError('ctx.guard is not a function');
  return dispatchInput(op as OperationContextLike & DispatchContextLike, send);
}

export function getConnectedBot(driver: MineflayerDriverHost): ConnectedMineflayerBotLike {
  if (!driver.session?.bot || driver.session.ended) throw error(E.NOT_CONNECTED, 'No connected bot.');
  return driver.session.bot;
}

export function wrapBotGenericPlace(driver: MineflayerDriverHost, bot: MineflayerBotLike | null | undefined): void {
  if (!bot || typeof bot._genericPlace !== 'function' || driver._wrappedGenericPlaceBots.has(bot)) return;
  const rawPlace = bot._genericPlace.bind(bot);
  const wrappedPlace: NonNullable<MineflayerBotLike['_genericPlace']> = (refBlock, faceVec, options) => {
    driver._inGenericPlaceDepth++;
    try { return rawPlace(refBlock, faceVec, options); }
    finally { driver._inGenericPlaceDepth--; }
  };
  bot._genericPlace = wrappedPlace;
  driver._wrappedGenericPlaceBots.add(bot);
  const s = driver.session;
  if (s && s.bot === bot && Array.isArray(s.removers)) {
    s.removers.push(() => {
      if (bot._genericPlace === wrappedPlace) bot._genericPlace = rawPlace;
      driver._wrappedGenericPlaceBots.delete(bot);
    });
  }
}

export async function connectDriver(driver: DriverSessionHost, epoch: number): Promise<void> {
  if (driver.session) throw error(E.BODY_BUSY, 'Driver already connected.');
  if (driver.profile.version !== TARGET_MC_VERSION) throw error(E.VERSION_MISMATCH, 'This driver requires Java 1.20.1.');
  driver.telemetryData = { lastTickAt: null, tickDeltas: [], blockPackets: 0, inventoryPackets: 0, lastWorldTime: null, serverTpsSamples: [] };
  driver.worldQuery.clear();
  driver._sharedSubchunkCache.clear();
  driver.setEpoch(epoch);
  const s = driver.session = driver.eventBridge.resetSessionState({
    controller: new AbortController(),
    bot: null,
    removers: [],
    warnings: new Map(),
    navigationMemory: new TripMemory(),
    damageKinds: damageKinds(driver.data.loginPacket?.dimensionCodec),
    damageTracker: new DamageWindowTracker(),
  }, 'connect')!;
  s.ultrawarm = null;
  s.dimensionMeta = null;
  s.dimensionTypes = new Map();
  s.fallWater = new MineflayerFallWater(driver, s);
  const { signal } = s.controller;
  try {
    const { host, port, auth, version, username } = driver.profile;
    const numericPort = typeof port === 'number' ? port : undefined;
    if (!driver.resolveEndpoint && !Number.isInteger(numericPort)) throw error(E.BAD_ARGUMENT, 'LAN profile requires an endpoint resolver.');
    const endpoint = driver.resolveEndpoint
      ? await abortable(driver.resolveEndpoint({ host: host ?? '127.0.0.1', port: port ?? undefined }, { signal }), signal) as { host: string; port: number; motd?: string | null }
      : { host: host ?? '127.0.0.1', port: numericPort ?? 25565, motd: null };
    s.lanMotd = typeof endpoint.motd === 'string' && endpoint.motd.trim() ? endpoint.motd.trim() : null;
    check(signal);
    const opts: UnknownRecord = { host: endpoint.host, port: endpoint.port, auth, version, username, hideErrors: true };
    if (driver.createBotImpl === mineflayer.createBot) {
      opts.plugins = {
        ...driver.plugins,
        physics: createGuardedPhysicsPlugin({
          onWarning: (drift) => {
            driver.emit('trace', {
              epoch: driver.epoch,
              cat: 'protocol',
              event: 'protocol_drift',
              level: 'warn',
              ok: false,
              reason: drift.target,
              detail: drift,
            });
          },
        }),
        digging: createDig763Plugin({
          ledger: driver.ledger,
          body: driver,
          getEpoch: () => driver.epoch,
          getDimension: () => driver.dimension(),
          sequenceCounter: s.sequenceCounter,
          ...(Number.isFinite(driver.verifier?.digConfirmTimeoutMs) && { confirmTimeoutMs: driver.verifier.digConfirmTimeoutMs }),
        }),
      };
    }
    if (auth === 'microsoft') {
      s.authPending = true;
      const gate: DriverSessionGate = Promise.withResolvers<void>();
      s.gate = gate;
      gate.promise.catch(() => {});
      const setAuthTimer = (ms: number) => {
        if (s.authTimer) clearTimeout(s.authTimer);
        s.authTimer = setTimeout(() => {
          if (driver.session === s && s.authPending && !s.ended) {
            s.ended = true;
            s.gate?.reject(error(E.AUTH_FAILED, 'Microsoft sign-in timed out.'));
          }
        }, ms);
        s.authTimer.unref?.();
      };
      setAuthTimer(300000);
      opts.onMsaCode = (data: unknown) => {
        if (driver.session !== s || s.ended) return;
        const dataRec = asRecord(data);
        const expiresIn = asFiniteNumber(dataRec?.expires_in);
        if (expiresIn !== null && expiresIn > 0) setAuthTimer(expiresIn * 1000);
        driver.emit('auth', { epoch: driver.epoch, state: 'microsoft_device_code', ...(dataRec ?? {}) });
      };
      driver.emit('auth', { epoch: driver.epoch, state: 'pending', auth: 'microsoft' });
    }
    const botCreator = driver.createBotImpl as (botOpts: UnknownRecord) => ConnectedMineflayerBotLike;
    const bot = s.bot = botCreator(opts);
    driver.eventBridge.bind(s, bot);
    if (!s.authPending) driver.armSpawn(s);
    driver.loadPathfinder?.(bot);
  } catch (err) {
    if (driver.session === s) await driver.disconnect();
    throw err;
  }
}

export function armDriverSpawn(driver: MineflayerDriverHost, s: DriverSession): void {
  const gate: DriverSessionGate = s.gate ?? (s.gate = Promise.withResolvers<void>());
  if (gate.armed) return;
  gate.armed = true;
  gate.promise.catch(() => {}); // A kick can precede the first waitForSpawn call.
  let settled = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  const timeout = setTimeout(() => gate.reject(error(E.TIMEOUT, 'Timed out waiting for spawn, inventory and loaded feet.')), 15000);
  const schedulePoll = () => {
    if (settled || gate.done || s.ended || driver.session !== s) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (settled || gate.done || s.ended || driver.session !== s) return;
      driver.checkSpawn(s);
      schedulePoll();
    }, 50);
    pollTimer.unref?.();
  };
  schedulePoll();
  gate.promise.finally(() => {
    settled = true;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    clearTimeout(timeout);
  }).catch(() => {});
}

export function checkDriverSpawn(driver: MineflayerDriverHost, s: DriverSession): void {
  const { bot, gate } = s;
  if (!gate || gate.done || s.ended || s.authPending || !gate.spawned || !bot?.entity?.position) return;
  if (!gate.inventory && !gate.syncRequested && Date.now() - (gate.spawnedAt ?? 0) >= 500 && bot.inventory?.slots) {
    gate.syncRequested = true;
    if (bot._syncWindow) {
      s.allowSpawnSync = true;
      let syncPromise: Promise<void>;
      try { syncPromise = Promise.resolve(bot._syncWindow(bot.inventory)); }
      finally { s.allowSpawnSync = false; }
      syncPromise.then(() => {
        if (driver.session === s && s.gate === gate) { gate.inventory = true; driver.checkSpawn(s); }
      }, (err: unknown) => gate.reject(err));
    } else {
      gate.inventory = true;
    }
  }
  if (!gate.inventory || bot.blockAt?.(vec(bot.entity.position).floored()) == null) return;
  if (s.waitingPhysicsAfterRespawn && Date.now() - (gate.spawnedAt ?? 0) < 1600) return;
  s.waitingPhysicsAfterRespawn = false;
  driver._ensureQuickBarSynced(s, bot);
  gate.done = true;
  gate.resolve();
  driver._emitReadinessIfChanged();
}

export function ensureQuickBarSynced(
  s: DriverSession | null,
  bot: MineflayerBotLike | null | undefined,
  op: OperationContextLike | null = null,
): void {
  if (!s || s.ended || s.quickBarSynced !== false) return;
  const rawSlot = bot?.quickBarSlot;
  const hb = typeof rawSlot === 'number' && Number.isInteger(rawSlot) && rawSlot >= 0 && rawSlot <= 8 ? rawSlot : 0;
  if (bot && canWriteClientPacket(bot)) {
    const w: unknown = op
      ? dispatchOp(op, () => writeClientPacket(bot, 'held_item_slot', { slotId: hb }))
      : writeClientPacket(bot, 'held_item_slot', { slotId: hb });
    if (w !== false) {
      bot.quickBarSlot = hb;
      bot.updateHeldItem?.();
      s.quickBarSynced = true;
    }
  } else {
    s.quickBarSynced = true;
  }
}

export function readinessStateOf(driver: MineflayerDriverHost): string {
  const s = driver.session;
  if (!s || s.ended) return 'offline';
  if (!s.gate?.done) return 'spawning';
  return driver.autonomy?.readinessState?.() === 'recovering' ? 'ready/recovering' : 'ready/available';
}

export function emitReadinessIfChanged(driver: DriverSessionHost, reason: string | null = null): void {
  const state = driver.readinessState();
  if (state !== 'ready/recovering' && state !== 'ready/available') return;
  const recoveryReason = state === 'ready/recovering' ? (reason ?? asString(driver.autonomy?._recoveryReason) ?? null) : null;
  if (driver._lastEmittedReadiness?.epoch === driver.epoch &&
      driver._lastEmittedReadiness?.state === state &&
      driver._lastEmittedReadiness?.reason === recoveryReason) return;
  driver._lastEmittedReadiness = { epoch: driver.epoch, state, reason: recoveryReason };
  driver.emit('readiness', {
    epoch: driver.epoch,
    state,
    ...(recoveryReason && { reason: recoveryReason }),
  });
}

export function waitForDriverSpawn(driver: MineflayerDriverHost, epoch?: number): Promise<void> {
  if (epoch !== driver.epoch) return Promise.reject(error(E.EPOCH_STALE, 'Spawn generation changed.'));
  const s = driver.session;
  if (!s?.bot || s.ended) return Promise.reject(error(E.NOT_CONNECTED, 'Bot is not connected.'));
  if (!s.gate) driver.armSpawn(s);
  return s.gate!.promise;
}

export function setDriverEpoch(driver: DriverSessionHost, epoch: number): void {
  if (epoch === driver.epoch) return;
  const prevEpoch = driver.epoch;
  driver._activeControlKeys.clear();
  driver._lastEmittedReadiness = null;
  driver.session?.fallWater?.reset?.('epoch_changed');
  driver.telemetryData.tickDeltas = [];
  driver.telemetryData.lastTickAt = null;
  driver.telemetryData.serverTpsSamples = [];
  driver.telemetryData.lastWorldTime = null;
  driver.epoch = epoch;
  driver.containerMemory?.clearEpoch?.(prevEpoch);
  if (!driver._sharedAutonomyBound || driver.autonomy.epoch !== epoch) {
    driver.autonomy.setEpoch(epoch);
    driver.autonomy.clearUnreachableCache();
  }
  if (!driver._sharedAutonomyBound) driver.stopLatch.onLifecycle('epoch');
  driver.worldQuery.clear();
  driver._sharedSubchunkCache.clear();
  driver.eventBridge.resetSessionState(driver.session, 'epoch');
  driver.emit('epoch', epoch);
  driver.ledger.reset();
  const s = driver.session;
  if (!s) return;
  if (s.authTimer) clearTimeout(s.authTimer);
  s.authTimer = null;
  if (!s.bot) s.controller.abort(interrupted());
  s.gate?.reject(error(E.EPOCH_STALE, 'Spawn generation changed.'));
  s.gate = null;
}

export function setDriverAutonomyStack(
  driver: MineflayerDriverHost,
  stack: AutonomyStack | null | undefined,
  stopLatch: StopLatch | null = null,
  { arbiter = null, isForegroundActive = null }: { arbiter?: DriverArbiterLike | null; isForegroundActive?: (() => boolean) | null } = {},
): void {
  if (!stack) return;
  driver.autonomy = stack;
  driver._sharedAutonomyBound = true;
  if (stopLatch) driver.stopLatch = stopLatch;
  if (arbiter !== undefined && arbiter !== null) driver._hostArbiter = arbiter;
  if (isForegroundActive !== undefined && isForegroundActive !== null) driver._isForegroundActive = isForegroundActive;
  if (driver.profile?.name && !stack._worldProfile) stack._worldProfile = driver.profile.name;
  if (driver.profile?.baseAnchor && !stack.getAnchor?.(ANCHOR_KINDS.BASE)) {
    stack.setAnchor?.(ANCHOR_KINDS.BASE, {
      ...driver.profile.baseAnchor,
      worldProfile: driver.profile.name,
      dimension: driver.profile.baseAnchor.dimension ?? 'overworld',
      source: 'profile',
    });
  }
  if (driver.epoch !== stack.epoch) {
    stack.setEpoch?.(driver.epoch);
    stack.clearUnreachableCache?.();
  }
  stack.setFallWaterReflex?.(driver._fallWaterReflexEnabled);
  stack.ensureSlotRules?.();
}

export function setDriverStopGeneration(driver: MineflayerDriverHost, gen: number, sampleAt = Date.now()): void {
  if (!Number.isSafeInteger(gen) || gen < driver.stopLatch.stopGeneration) return;
  if (gen > driver.stopLatch.stopGeneration) {
    driver.stopLatch.stop(sampleAt);
    driver.stopLatch.stopGeneration = gen;
  }
  if (gen > (driver._appliedStopGen ?? 0)) {
    driver._appliedStopGen = gen;
    driver.session?.fallWater?.interrupt?.('stop_latch');
    driver.autonomy.clearAnchor(ANCHOR_KINDS.WORK);
    driver.autonomy.clearReturnIntent();
    if (driver.session) {
      driver._cancelSmoothGaze(driver.session);
      driver.session.foregroundAnchors.length = 0;
      driver.session.foregroundRetreats?.clear();
      driver.session.attributedDrops?.clear();
    }
  }
}

export function setDriverAutonomyPolicy(
  driver: MineflayerDriverHost,
  { autoDefend, fallWaterReflex }: { autoDefend?: boolean; fallWaterReflex?: boolean } = {},
): void {
  if (autoDefend !== undefined) driver.autoDefend = autoDefend !== false;
  if (fallWaterReflex !== undefined) {
    driver._fallWaterReflexEnabled = fallWaterReflex === true;
    driver.autonomy.setFallWaterReflex(fallWaterReflex);
    if (!driver.autonomy.fallWaterReflex) driver.session?.fallWater?.interrupt?.('policy_disabled');
  }
}

export function bindDriverNavigation(driver: MineflayerDriverHost, port: DriverNavigationPortLike | null | undefined): void {
  driver.navigationPort = port ?? null;
  if (port?.blockPolicy) driver.blockPolicy = port.blockPolicy as MineflayerDriverHost['blockPolicy'];
  if (port?.autonomyAuthority?.stack) {
    setDriverAutonomyStack(
      driver,
      port.autonomyAuthority.stack,
      port.autonomyAuthority.stopLatch ?? null,
      {
        arbiter: port.autonomyAuthority.arbiter ?? null,
        isForegroundActive: port.autonomyAuthority.isForegroundActive ?? null,
      },
    );
  }
  if (port?.verifier) {
    if (driver.verifier && driver.verifier !== port.verifier) {
      driver.verifier.dispose?.();
    }
    driver.verifier = port.verifier;
    if (driver.actionTxn) driver.actionTxn.placementVerifier = port.verifier;
  }
}

export async function disconnectDriver(driver: DriverSessionHost): Promise<void> {
  const s = driver.session;
  if (!s) return;
  driver._cancelSmoothGaze(s);
  driver._activeHold = null;
  driver._activeControlKeys.clear();
  s.fallWater?.interrupt?.('disconnect');
  if (s.authTimer) clearTimeout(s.authTimer);
  s.authTimer = null;
  s.controller.abort(interrupted());
  s.gate?.reject(interrupted());
  driver.controls.abort(interrupted());
  driver.controls = new AbortController();
  driver.session = null;
  driver.worldQuery.clear();
  driver._sharedSubchunkCache.clear();
  driver.containerMemory?.clearEpoch?.();
  driver.autonomy.clearUnreachableCache();
  for (const off of s.removers) off();
  if (s.bot) {
    s.bot.on?.('error', () => {});
    s.bot.end?.();
  }
  driver.ledger.reset();
  driver.ledger.seenIds.clear();
  driver.telemetryData.lastTickAt = null;
  driver.telemetryData.lastWorldTime = null;
  driver.telemetryData.serverTpsSamples = [];
}

export function computeDriverTelemetry(driver: MineflayerDriverHost): UnknownRecord {
  const bot = driver.session?.bot;
  const connected = Boolean(bot && !driver.session?.ended);
  const deltas = driver.telemetryData.tickDeltas;
  const sorted = deltas.length ? [...deltas].sort((a, b) => a - b) : [];
  const avgMs = sorted.length ? Number((sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(2)) : null;
  const p95Ms = sorted.length ? Number(sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)].toFixed(2)) : null;
  const clientPhysicsHz = avgMs && avgMs > 0 ? Number((1000 / avgMs).toFixed(1)) : null;
  const tpsSamples = driver.telemetryData.serverTpsSamples;
  const serverTps = tpsSamples.length
    ? Number((tpsSamples.reduce((a, b) => a + b, 0) / tpsSamples.length).toFixed(1))
    : null;
  const estTps = serverTps ?? (clientPhysicsHz !== null ? Number(Math.min(20, clientPhysicsHz).toFixed(1)) : null);
  return {
    connected,
    tick_avg_ms: avgMs,
    tick_p95_ms: p95Ms,
    est_tps: estTps,
    server_tps: serverTps,
    client_physics_hz: clientPhysicsHz,
    ping_ms: connected ? (bot?.player?.ping ?? null) : null,
    loaded_entities: connected ? Object.keys(bot?.entities ?? {}).length : 0,
    block_packets: driver.telemetryData.blockPackets,
    inventory_packets: driver.telemetryData.inventoryPackets,
    active_fenced_cells: driver.verifier?.activeFencedCount?.() ?? 0,
  };
}
