import mineflayer from 'mineflayer';
import { ERROR_CODES as E } from '../../contracts/index.js';
import { extractHashedSeedHex } from './world-fingerprint.js';
import { clientChannel, getProtocolAdapter } from './protocol-adapter.js';
import { ANCHOR_KINDS } from '../autonomy-stack.js';
import { resetCombatEpisodeEvidence } from '../combat/evidence.js';
import type { DriverSession, MineflayerDriverHost } from '../driver-types.js';
import {
  asRecord,
  errorCode,
  errorMessage,
  type EventSourceLike,
  type MineflayerBotLike,
  type UnknownRecord,
  type Vec3Like,
} from './types.js';
import {
  deathHint,
  dimensionName,
  error,
  point,
  resetAir,
  samePoint,
  toWorldAge,
  xyz,
} from '../world/driver-helpers.js';
import {
  asFallWater,
  createTacticalContext,
  resetDriverSessionState,
  setBotOxygenLevel,
  setBoundedWarning,
  shouldInvalidateContainerMemory,
  type BridgeBindContext,
  type DriverReflexObserver,
  type WindowTransport,
} from './event-bridge-session.js';
import { bindEntityAndCombatEvents } from './event-bridge-entities.js';
import { bindWorldAndWindowPackets, installBotWrappersAndGatedWrite } from './event-bridge-packets.js';

export { shouldInvalidateContainerMemory };

export class BotEventBridge {
  readonly driver: MineflayerDriverHost;
  readonly windowTransport: WindowTransport;
  readonly reflexObserver: DriverReflexObserver;

  constructor(driver: MineflayerDriverHost, windowTransport: WindowTransport, reflexObserver: DriverReflexObserver) {
    this.driver = driver;
    this.windowTransport = windowTransport;
    this.reflexObserver = reflexObserver;
  }

  resetSessionState(raw: null, mode?: string, opts?: { dimension?: string | null }): null;
  resetSessionState(raw: DriverSession | UnknownRecord, mode?: string, opts?: { dimension?: string | null }): DriverSession;
  resetSessionState(raw: DriverSession | UnknownRecord | null, mode?: string, opts?: { dimension?: string | null }): DriverSession | null;
  resetSessionState(
    raw: DriverSession | UnknownRecord | null,
    mode = 'connect',
    opts: { dimension?: string | null } = {},
  ): DriverSession | null {
    return resetDriverSessionState(this.driver, this.windowTransport, raw, mode, opts);
  }

  bind(s: DriverSession, bot: MineflayerBotLike): void {
    const proto = getProtocolAdapter(bot.version);
    const channel = clientChannel(bot);
    const on = (
      emitter: EventSourceLike | null | undefined,
      type: string,
      fn: (...args: unknown[]) => void,
      prepend: boolean | { prepend?: boolean } = false,
    ) => {
      if (!emitter || typeof emitter.on !== 'function') return;
      const handler = (...args: unknown[]) => { if (this.driver.session === s && !s.ended) fn(...args); };
      const shouldPrepend = prepend === true || (typeof prepend === 'object' && prepend?.prepend === true);
      if (shouldPrepend && typeof emitter.prependListener === 'function') emitter.prependListener(type, handler);
      else emitter.on(type, handler);
      s.removers.push(() => emitter.off?.(type, handler));
    };

    const event = (type: string, payload: UnknownRecord) => this.driver.emit(type, { epoch: this.driver.epoch, ...payload });
    const recordCatchWarning = (warnKey: string) => {
      if (!s.warnings) s.warnings = new Map();
      setBoundedWarning(s.warnings, warnKey, (s.warnings.get(warnKey) ?? 0) + 1);
    };

    let reflexForceActive = false;
    let reflexForceDeferred = false;
    const sendReflex = () => {
      if (reflexForceActive) {
        reflexForceDeferred = true;
        return;
      }
      reflexForceActive = true;
      reflexForceDeferred = false;
      queueMicrotask(() => {
        const runDeferred = reflexForceDeferred;
        reflexForceActive = false;
        reflexForceDeferred = false;
        if (runDeferred && this.driver.session === s && !s.ended) {
          this.reflexObserver.observeReflex(s, bot, Date.now(), event, { forceEval: true });
        }
      });
      this.reflexObserver.observeReflex(s, bot, Date.now(), event, { forceEval: true });
    };

    const ctx: BridgeBindContext = {
      driver: this.driver,
      windowTransport: this.windowTransport,
      reflexObserver: this.reflexObserver,
      session: s,
      bot,
      channel,
      proto,
      on,
      event,
      sendReflex,
      recordCatchWarning,
    };

    on(bot, 'protocol_drift', (rawDrift: unknown) => {
      const drift = asRecord(rawDrift) ?? { message: String(rawDrift ?? 'protocol_drift') };
      const reason = typeof drift.target === 'string'
        ? drift.target
        : (typeof drift.reason === 'string' ? drift.reason : 'protocol_drift');
      this.driver.emit('trace', {
        epoch: this.driver.epoch,
        cat: 'protocol',
        event: 'protocol_drift',
        level: 'warn',
        ok: false,
        reason,
        detail: drift,
      });
    });

    s.removers.push(() => {
      if (s._combatEpisodeStore) {
        resetCombatEpisodeEvidence(s._combatEpisodeStore);
        s._combatEpisodeStore = null;
      }
    });

    installBotWrappersAndGatedWrite(ctx);

    const completeAuth = () => {
      if (!s.authPending) return;
      s.authPending = false;
      if (s.authTimer) clearTimeout(s.authTimer);
      s.authTimer = null;
      this.driver.emit('auth', { epoch: this.driver.epoch, state: 'authenticated' });
      this.driver.armSpawn(s);
    };
    on(channel, 'session', completeAuth);
    on(channel, 'connect', completeAuth);
    on(bot, 'connect', completeAuth);
    on(bot, 'login', completeAuth);
    on(channel, 'error', (err: unknown) => {
      const raw = err instanceof Error ? err.message : String(err ?? 'client error');
      const errCd = errorCode(err);
      const code = errCd && errCd.length ? `${errCd}: ` : '';
      const clean = raw.replace(/\s+/g, ' ').trim() || 'client error';
      console.warn(`[mineflayer:_client] ${code}${clean}`.slice(0, 256));
    });
    for (const type of ['error', 'kicked', 'end']) on(bot, type, (reason: unknown) => {
      const wasAuth = s.authPending;
      s.authPending = false;
      if (s.authTimer) clearTimeout(s.authTimer);
      s.authTimer = null;
      s.ended = true;
      asFallWater(s.fallWater)?.interrupt?.(type);
      if (wasAuth) s.gate?.reject?.(error(E.AUTH_FAILED, `Microsoft sign-in failed (${type}): ${errorMessage(reason)}`));
      else s.gate?.reject?.(error(E.NOT_CONNECTED, `Bot ${type}: ${String(reason)}`));
      this.driver.ledger.reset();
      event('lifecycle', { type, reason });
    });

    const readWorldName = (packet: UnknownRecord | null) => {
      const worldState = asRecord(packet?.worldState);
      const raw = worldState?.worldName ?? packet?.worldName ?? null;
      return typeof raw === 'string' && raw.length ? raw.replace(/^minecraft:/, '') : null;
    };
    function joinedDimension(packet: UnknownRecord | null) {
      const state = asRecord(packet?.worldState) ?? packet;
      const type = state?.worldType ?? state?.dimension;
      s.dimensionType = typeof type === 'string' ? type.replace(/^minecraft:/, '') : null;
      s.fallWaterLevel = readWorldName(packet);
      const meta = s.dimensionType != null ? (s.dimensionTypes.get(s.dimensionType) ?? null) : null;
      s.dimensionMeta = meta;
      const uw = meta?.ultrawarm;
      s.ultrawarm = typeof uw === 'boolean' ? uw : (asRecord(uw) as { ultrawarm?: boolean } | null);
    }
    on(channel, 'login', (rawPacket: unknown) => {
      const packet = asRecord(rawPacket);
      asFallWater(s.fallWater)?.reset?.('login');
      resetAir(s);
      s.dimensionTypes = proto.decodeDimensionTypes(packet?.dimensionCodec);
      joinedDimension(packet);
      if (packet?.dimensionCodec) s.damageKinds = proto.decodeDamageTypes(packet.dimensionCodec);
      const levelId = readWorldName(packet);
      if (levelId) s.levelId = levelId;
      const seedHex = extractHashedSeedHex(packet?.hashedSeed);
      if (seedHex) s.hashedSeed = seedHex;
    }, true);
    on(channel, 'spawn_position', (rawPacket: unknown) => {
      const pos = point(asRecord(rawPacket)?.location);
      if (pos) s.spawnPos = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
    }, true);
    on(channel, 'respawn', (rawPacket: unknown) => {
      const packet = asRecord(rawPacket);
      s.quickBarSynced = false;
      asFallWater(s.fallWater)?.reset?.('respawn');
      joinedDimension(packet);
      const levelId = readWorldName(packet);
      if (s.levelId && levelId && levelId !== s.levelId) s.respawnLevelChanged = true;
      if (levelId) s.levelId = levelId;
      const seedHex = extractHashedSeedHex(packet?.hashedSeed);
      if (seedHex) s.hashedSeed = seedHex;
      const last = asRecord(packet?.death), pos = point(last?.location), dimension = dimensionName(last?.dimensionName);
      if (pos && dimension) {
        const prior = s.lastDeathHint;
        const priorPos = asRecord(prior?.pos) as Partial<Vec3Like> | null;
        const at = s.pendingDeathAt ?? (prior?.dimension === dimension && samePoint(priorPos, pos) ? (prior.at as number | null) : null);
        s.lastDeathHint = deathHint(pos, dimension, at, 'respawn_packet');
      }
      s.pendingDeathAt = null;
    }, true);
    on(bot, 'game', () => {
      const dimKey = typeof s.dimensionType === 'string' || typeof s.dimensionType === 'number' ? s.dimensionType : null;
      const meta = bot.game?.dimension === s.dimensionType && dimKey != null ? (s.dimensionTypes.get(dimKey) ?? null) : null;
      s.dimensionMeta = meta;
      const uw = meta?.ultrawarm;
      s.ultrawarm = typeof uw === 'boolean' ? uw : (asRecord(uw) as { ultrawarm?: boolean } | null);
    });
    on(channel, 'player_info', (p: unknown) => asFallWater(s.fallWater)?.ping?.(p, Date.now()));

    bindEntityAndCombatEvents(ctx);

    on(bot, 'death', () => {
      const pos = point(bot.entity?.position) ?? s.lastAlivePose;
      const deathNow = Date.now();
      s.pendingDeathAt = deathNow;
      if (pos) s.lastDeathHint = deathHint(pos, dimensionName(bot.game?.dimension) ?? dimensionName(s.dimension), s.pendingDeathAt, 'observed_pose');
      const recentDmg = Array.isArray(s.recentDamageEvents)
        ? s.recentDamageEvents.filter((ev) => ev && ev.epoch === this.driver.epoch && deathNow - ev.at <= 15_000)
        : [];
      const fatalDamage = recentDmg.length ? recentDmg[recentDmg.length - 1] : null;
      const attributedCause = fatalDamage?.damageType
        ?? (fatalDamage?.sourceName ? `entity:${fatalDamage.sourceName}` : null);
      resetAir(s);
      asFallWater(s.fallWater)?.interrupt?.('death'); s.ultrawarm = null; s.dimensionMeta = null;
      s.tactical = createTacticalContext(); s.tacticalInputs = null;
      s.foregroundRetreats?.clear();
      if (s._combatEpisodeStore) resetCombatEpisodeEvidence(s._combatEpisodeStore);
      s._combatEpisodeStore = null;
      this.driver.autonomy.clearAnchor(ANCHOR_KINDS.WORK); this.driver.autonomy.clearReturnIntent();
      this.driver.autonomy.setEpoch?.(this.driver.epoch, 'death');
      this.driver._emitReadinessIfChanged('death');
      const hint = s.lastDeathHint;
      event('lifecycle', {
        type: 'death',
        ...(attributedCause ? { deathCause: attributedCause } : {}),
        ...(fatalDamage ? { deathDamage: fatalDamage } : {}),
        ...(recentDmg.length ? { recentDamageEvents: recentDmg.slice(-5) } : {}),
        ...(hint && { deathPos: hint.pos, deathDimension: hint.dimension, deathAt: hint.at, lastDeathHint: hint }),
      });
    });
    on(bot, 'respawn', () => {
      const oldWin = bot.currentWindow ?? null;
      bot.currentWindow = null;
      const dimension = bot.game?.dimension;
      const type = (s.dimension && dimension !== s.dimension) || s.respawnLevelChanged ? 'dimension' : 'respawn';
      if (type === 'dimension') {
        const edges = asRecord(s.navigationMemory?.edges);
        if (typeof edges?.clear === 'function') (edges.clear as () => void)();
      }
      this.driver.worldQuery.clear();
      this.resetSessionState(s, 'respawn', { dimension: dimension ?? null });
      const clientListenerCount = typeof channel?.listenerCount === 'function'
        ? channel.listenerCount('position')
        : 0;
      if (this.driver.createBotImpl === mineflayer.createBot || clientListenerCount > 0) {
        s.waitingPhysicsAfterRespawn = true;
      }
      this.driver.ledger.reset();
      if (oldWin) {
        try { bot.emit?.('windowClose', oldWin); } catch {
          recordCatchWarning('respawn_window_close_err');
        }
      }
      this.driver.autonomy.setEpoch?.(this.driver.epoch, type, { respawnPos: bot.entity?.position ? xyz(bot.entity.position) : null });
      event('lifecycle', {
        type, dimension, ...(s.levelId && { levelId: s.levelId }),
        ...(s.lastDeathHint && { lastDeathHint: s.lastDeathHint }),
      });
      this.driver._emitReadinessIfChanged(type);
      if (!s.gate) this.driver.armSpawn(s);
    });
    on(bot, 'spawn', () => {
      if (s.authPending) completeAuth();
      if (!s.gate) this.driver.armSpawn(s);
      setBotOxygenLevel(bot, s.ownOxygenLevel);
      s.dimension = bot.game?.dimension;
      s.lastDamageSourceId = null;
      s.lastDamageSourceAt = null;
      s.lastDamageType = null;
      s.lastDamageTypeAt = null;
      s.recentDamageEvents = [];
      const resetTracker = s.damageTracker?.reset as ((hp?: number, abs?: number) => void) | undefined;
      resetTracker?.call(s.damageTracker, bot.health, bot.entity?.absorption ?? bot.absorption ?? s.absorption ?? 0);
      if (s.gate) { s.gate.spawned = true; s.gate.spawnedAt = Date.now(); }
      this.driver.checkSpawn(s);
      if (s.gate?.done && !s.ended && s.quickBarSynced === false) this.driver._ensureQuickBarSynced(s, bot);
    });
    const onPhysicsReady = () => {
      if ((bot.health ?? 0) > 0) s.lastAlivePose = point(bot.entity?.position);
      if (s.waitingPhysicsAfterRespawn) {
        s.waitingPhysicsAfterRespawn = false;
        this.driver.checkSpawn(s);
      }
    };
    on(bot, 'forcedMove', onPhysicsReady);
    on(bot, 'forcedMove', () => {
      const fw = asFallWater(s.fallWater);
      if (fw?.lease) fw.interrupt?.('position_corrected');
      else if (fw) fw.fallPeakY = null;
    });
    on(bot, 'physicsTick', onPhysicsReady);

    const playerMessages = new WeakMap<object, unknown>();
    on(bot, 'message', (message: unknown, position: unknown, sender: unknown) => {
      if (position === 'chat' && sender && message && typeof message === 'object') playerMessages.set(message, sender);
    });
    on(bot, 'chat', (name: unknown, text: unknown, _translate: unknown, message: unknown) => {
      const nameStr = typeof name === 'string' ? name : '';
      const uuid = bot.players?.[nameStr]?.uuid ?? null;
      if (nameStr === bot.username || (message && typeof message === 'object' && (!playerMessages.has(message) ||
          (uuid && playerMessages.get(message) !== uuid)))) return;
      event('chat', { name: nameStr, text, uuid });
    });
    on(bot, 'health', () => {
      const now = Date.now();
      this.reflexObserver.recordDamageSample(s, bot, now);
      for (const [type, value, threshold] of [['low_food', bot.food ?? 20, 14], ['low_health', bot.health ?? 20, 12]] as const) {
        if (value <= threshold && now - (s.warnings.get(type) ?? -Infinity) >= 10000) {
          setBoundedWarning(s.warnings, type, now); event('environment', { type, text: `${type}: ${value}` });
        }
      }
      sendReflex();
    });
    on(bot, 'breath', () => {
      if (s.suppressForeignBreath) {
        const { prevOxygen } = s.suppressForeignBreath;
        s.suppressForeignBreath = null;
        setBotOxygenLevel(bot, prevOxygen);
        return;
      }
      sendReflex();
    });
    on(channel, 'update_time', (rawPacket: unknown) => {
      const packet = asRecord(rawPacket);
      const age = toWorldAge(packet?.age);
      if (age == null) return;
      const now = Date.now(), prev = this.driver.telemetryData.lastWorldTime;
      const fw = asFallWater(s.fallWater);
      if (prev && age > prev.age && now > prev.at) {
        const tps = Math.min(20, ((age - prev.age) * 1000) / (now - prev.at));
        if (fw) fw.tpsAt = now;
        this.driver.telemetryData.serverTpsSamples.push(tps);
        if (this.driver.telemetryData.serverTpsSamples.length > 20) this.driver.telemetryData.serverTpsSamples.shift();
      } else if (fw) fw.tpsAt = null;
      this.driver.telemetryData.lastWorldTime = { age, at: now };
    });

    bindWorldAndWindowPackets(ctx);
  }
}
