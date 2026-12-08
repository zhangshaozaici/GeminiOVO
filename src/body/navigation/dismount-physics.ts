import { createRequire, Module } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  getProtocolAdapter,
  offClientPacket,
  onClientPacket,
} from '../protocol/protocol-adapter.js';

export interface VehicleEntityLike {
  id?: number;
  passengers?: VehicleEntityLike[];
  vehicle?: VehicleEntityLike | null;
}

export interface DismountBotLike {
  vehicle?: VehicleEntityLike | null;
  entity?: VehicleEntityLike | null;
  entities?: Record<number, VehicleEntityLike | undefined>;
  emit?(event: string, ...args: unknown[]): unknown;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export type PhysicsPluginFn = (bot: DismountBotLike, options?: unknown) => unknown;

export interface ProtocolDriftEvent {
  kind: 'protocol_drift';
  target: 'mineflayer_physics' | 'prismarine_physics';
  status: 'drifted' | 'error';
  version: string | null;
  missingAnchors: string[];
  ambiguousAnchors: string[];
  message: string;
}

export interface PhysicsProbeResult {
  target: 'mineflayer_physics' | 'prismarine_physics';
  status: 'native' | 'patched' | 'drifted' | 'error';
  version: string | null;
  matchedAnchors: string[];
  missingAnchors: string[];
  ambiguousAnchors: string[];
  message?: string;
}

export interface PhysicsProbeReport {
  mineflayer: PhysicsProbeResult | null;
  prismarine: PhysicsProbeResult | null;
  drifts: ProtocolDriftEvent[];
}

export interface ClimbablePhysicsOptions {
  source?: string;
  version?: string | null;
  onWarning?: (event: ProtocolDriftEvent) => void;
  skipCache?: boolean;
}

export interface GuardedPhysicsPluginOptions {
  source?: string;
  version?: string | null;
  climbableSource?: string;
  climbableVersion?: string | null;
  onWarning?: (event: ProtocolDriftEvent) => void;
  skipCache?: boolean;
}

interface CompilableModule extends Module {
  _compile?: (code: string, filename: string) => void;
}

function getNodeModulePaths(from: string): string[] {
  const fn: unknown = Object.getOwnPropertyDescriptor(Module, '_nodeModulePaths')?.value;
  if (typeof fn !== 'function') throw new Error('Node Module._nodeModulePaths unavailable');
  return (fn as (dir: string) => string[]).call(Module, from);
}

function isPhysicsPluginFn(v: unknown): v is PhysicsPluginFn {
  return typeof v === 'function';
}

function asVehicleEntity(v: unknown): VehicleEntityLike | null {
  return v && typeof v === 'object' ? (v as VehicleEntityLike) : null;
}

function countOccurrences(source: string, needle: string): number {
  if (!needle) return 0;
  return source.split(needle).length - 1;
}

const require = createRequire(import.meta.url);
const installedBots = new WeakMap<object, () => void>();
const MAX_TRACKED_VEHICLES = 256;

let cachedCompiledPlugin: PhysicsPluginFn | undefined;
let cachedMineflayerProbe: PhysicsProbeResult | null = null;
let cachedMineflayerDrifts: ProtocolDriftEvent[] = [];

let cachedClimbableMod: unknown;
let cachedClimbableProbe: PhysicsProbeResult | null = null;
let cachedClimbableDrifts: ProtocolDriftEvent[] = [];

function emitDriftWarning(
  drift: ProtocolDriftEvent,
  onWarning?: (event: ProtocolDriftEvent) => void,
): void {
  onWarning?.(drift);
  process.emitWarning(`[protocol_drift:${drift.target}] ${drift.message}`);
}

/**
 * Structurally probes `prismarine-physics` source for native 1.20.1 vine/climbable
 * support or patchable `isOnLadder` / `scaffoldingId` anchors without pinning a package version.
 */
export function probeClimbablePhysicsSource(
  rawSource: string,
  version: string | null = null,
): PhysicsProbeResult {
  const source = rawSource.replaceAll('\r\n', '\n');
  const anchors = getProtocolAdapter().physicsAnchors;
  const hasIsOnLadder = countOccurrences(source, anchors.prismarineIsOnLadder) >= 1;
  const nativeExtraVines = anchors.extraClimbableBlocks.every((name) => source.includes(name));

  if (hasIsOnLadder && nativeExtraVines) {
    return {
      target: 'prismarine_physics',
      status: 'native',
      version,
      matchedAnchors: ['isOnLadder', 'extraClimbableBlocks'],
      missingAnchors: [],
      ambiguousAnchors: [],
      message: 'Upstream prismarine-physics natively handles 1.20.1 Nether/cave climbable vines; patch skipped.',
    };
  }

  const matchedAnchors: string[] = [];
  const missingAnchors: string[] = [];
  const ambiguousAnchors: string[] = [];

  if (hasIsOnLadder) matchedAnchors.push('isOnLadder');
  else missingAnchors.push('isOnLadder');

  const uniqueProbes: ReadonlyArray<readonly [string, string]> = [
    ['scaffoldingDecl', anchors.prismarineScaffoldingDecl],
    ['scaffoldingCheck', anchors.prismarineScaffoldingCheck],
  ];
  for (const [name, needle] of uniqueProbes) {
    const count = countOccurrences(source, needle);
    if (count === 1) matchedAnchors.push(name);
    else if (count === 0) missingAnchors.push(name);
    else ambiguousAnchors.push(name);
  }

  if (missingAnchors.length > 0 || ambiguousAnchors.length > 0) {
    return {
      target: 'prismarine_physics',
      status: 'drifted',
      version,
      matchedAnchors,
      missingAnchors,
      ambiguousAnchors,
      message: `prismarine-physics anchor drift${version ? ` (${version})` : ''}: missing=[${missingAnchors.join(',')}] ambiguous=[${ambiguousAnchors.join(',')}]`,
    };
  }

  return {
    target: 'prismarine_physics',
    status: 'patched',
    version,
    matchedAnchors,
    missingAnchors: [],
    ambiguousAnchors: [],
  };
}

/**
 * Structurally probes `mineflayer/lib/plugins/physics.js` source for native dismount
 * handling or patchable `shouldUsePhysics` lifecycle anchors without rejecting upgraded versions.
 */
export function probeMineflayerPhysicsSource(
  rawSource: string,
  version: string | null = null,
): PhysicsProbeResult {
  const source = rawSource.replaceAll('\r\n', '\n');
  const anchors = getProtocolAdapter().physicsAnchors;

  if (/bot\.on\(\s*['"]dismount['"]/.test(source)) {
    return {
      target: 'mineflayer_physics',
      status: 'native',
      version,
      matchedAnchors: ['nativeDismountListener'],
      missingAnchors: [],
      ambiguousAnchors: [],
      message: 'Upstream mineflayer physics plugin natively handles dismount; dismount patch skipped.',
    };
  }

  const matchedAnchors: string[] = [];
  const missingAnchors: string[] = [];
  const ambiguousAnchors: string[] = [];

  const uniqueProbes: ReadonlyArray<readonly [string, string]> = [
    ['shouldUsePhysicsDecl', anchors.shouldUsePhysicsDecl],
    ['mountListener', anchors.mountListener],
    ['deathListener', anchors.deathListener],
    ['respawnListener', anchors.respawnListener],
    ['loginListener', anchors.loginListener],
    ['startConfigurationListener', anchors.startConfigurationListener],
  ];

  for (const [name, needle] of uniqueProbes) {
    const count = countOccurrences(source, needle);
    if (count === 1) matchedAnchors.push(name);
    else if (count === 0) missingAnchors.push(name);
    else ambiguousAnchors.push(name);
  }

  if (missingAnchors.length > 0 || ambiguousAnchors.length > 0) {
    return {
      target: 'mineflayer_physics',
      status: 'drifted',
      version,
      matchedAnchors,
      missingAnchors,
      ambiguousAnchors,
      message: `mineflayer physics anchor drift${version ? ` (${version})` : ''}: missing=[${missingAnchors.join(',')}] ambiguous=[${ambiguousAnchors.join(',')}]`,
    };
  }

  return {
    target: 'mineflayer_physics',
    status: 'patched',
    version,
    matchedAnchors,
    missingAnchors: [],
    ambiguousAnchors: [],
  };
}

/**
 * Returns the latest structural probe results and recorded drift events.
 */
export function getPhysicsProbeStatus(): PhysicsProbeReport {
  return {
    mineflayer: cachedMineflayerProbe,
    prismarine: cachedClimbableProbe,
    drifts: [...cachedMineflayerDrifts, ...cachedClimbableDrifts],
  };
}

/**
 * Returns a prismarine-physics module whose `isOnLadder` includes 1.20.1 Nether/cave vines
 * alongside `ladder`, `vine`, and `scaffolding`, using structural anchor + feature probing.
 */
export function createClimbablePhysics(options: ClimbablePhysicsOptions = {}): unknown {
  const useCache = !options.skipCache && options.source === undefined;
  if (useCache && cachedClimbableMod) {
    for (const drift of cachedClimbableDrifts) {
      options.onWarning?.(drift);
    }
    return cachedClimbableMod;
  }

  const mfRequire = createRequire(require.resolve('mineflayer/package.json'));
  const path = mfRequire.resolve('prismarine-physics');
  const original: unknown = mfRequire(path);
  let resolvedVersion: string | null = options.version ?? null;
  if (resolvedVersion === null) {
    try {
      const ppPkg = mfRequire('prismarine-physics/package.json') as { version?: string };
      resolvedVersion = typeof ppPkg?.version === 'string' ? ppPkg.version : null;
    } catch {
      resolvedVersion = null;
    }
  }

  const anchors = getProtocolAdapter().physicsAnchors;
  const drifts: ProtocolDriftEvent[] = [];
  let resultMod: unknown = original;
  let probe: PhysicsProbeResult;

  try {
    const source = (options.source ?? readFileSync(path, 'utf8')).replaceAll('\r\n', '\n');
    probe = probeClimbablePhysicsSource(source, resolvedVersion);

    if (probe.status === 'native') {
      resultMod = original;
    } else if (probe.status === 'drifted') {
      const drift: ProtocolDriftEvent = {
        kind: 'protocol_drift',
        target: 'prismarine_physics',
        status: 'drifted',
        version: resolvedVersion,
        missingAnchors: [...probe.missingAnchors],
        ambiguousAnchors: [...probe.ambiguousAnchors],
        message: probe.message ?? 'unexpected prismarine-physics climbable anchors',
      };
      drifts.push(drift);
      emitDriftWarning(drift, options.onWarning);
      resultMod = original;
    } else {
      const patched = source
        .replace(
          anchors.prismarineScaffoldingDecl,
          `${anchors.prismarineScaffoldingDecl}\n  const extraClimbableIds = new Set(${JSON.stringify([...anchors.extraClimbableBlocks])}.map((n) => blocksByName[n]?.id).filter((id) => id != null))`
        )
        .replace(
          anchors.prismarineScaffoldingCheck,
          `${anchors.prismarineScaffoldingCheck}\n    if (extraClimbableIds.has(block.type)) { return true }`
        );
      const mod: CompilableModule = new Module(path);
      if (typeof mod._compile !== 'function') {
        throw new Error('Node Module._compile unavailable');
      }
      mod.filename = path;
      mod.paths = getNodeModulePaths(dirname(path));
      mod._compile(patched, path);
      resultMod = mod.exports;
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    probe = {
      target: 'prismarine_physics',
      status: 'error',
      version: resolvedVersion,
      matchedAnchors: [],
      missingAnchors: [],
      ambiguousAnchors: [],
      message: `Using unmodified prismarine-physics: ${message}`,
    };
    const drift: ProtocolDriftEvent = {
      kind: 'protocol_drift',
      target: 'prismarine_physics',
      status: 'error',
      version: resolvedVersion,
      missingAnchors: [],
      ambiguousAnchors: [],
      message: probe.message ?? message,
    };
    drifts.push(drift);
    emitDriftWarning(drift, options.onWarning);
    resultMod = original;
  }

  if (useCache) {
    cachedClimbableMod = resultMod;
    cachedClimbableProbe = probe;
    cachedClimbableDrifts = drifts;
  }
  return resultMod;
}

function removePassenger(vehicle: VehicleEntityLike | null | undefined, passengerEntity: VehicleEntityLike) {
  if (!vehicle || !Array.isArray(vehicle.passengers)) return;
  const idx = vehicle.passengers.indexOf(passengerEntity);
  if (idx !== -1) vehicle.passengers.splice(idx, 1);
}

/**
 * Patches Mineflayer vehicle dismount gaps idempotently:
 * 1) `set_passengers` omitting the bot previously left `bot.vehicle` set without emitting `'dismount'`.
 * 2) `entityGone` is emitted on `bot`, whereas upstream Mineflayer listened on the low-level client channel.
 */
export function installDismountFix(bot: DismountBotLike | null | undefined): () => void {
  if (!bot || typeof bot !== 'object') return () => {};
  const existingDispose = installedBots.get(bot);
  if (existingDispose) return existingDispose;
  const passengersByVehicle = new Map<number, Set<number>>();

  const clearBotVehicle = (vehicle: VehicleEntityLike | null | undefined, entityId: number | undefined) => {
    const matches = bot.vehicle && (bot.vehicle === vehicle || (entityId != null && bot.vehicle.id === entityId));
    if (!matches) return;
    const originalVehicle = bot.vehicle;
    bot.vehicle = null;
    if (bot.entity && (bot.entity.vehicle === originalVehicle || (vehicle && bot.entity.vehicle === vehicle))) {
      bot.entity.vehicle = null;
    }
    bot.emit?.('dismount', originalVehicle);
  };

  const onSetPassengers = (pkt: unknown = {}) => {
    const rec = pkt && typeof pkt === 'object' ? (pkt as { entityId?: unknown; passengers?: unknown }) : {};
    const entityId = typeof rec.entityId === 'number' ? rec.entityId : undefined;
    const nextList: number[] = Array.isArray(rec.passengers)
      ? rec.passengers.filter((id): id is number => typeof id === 'number')
      : [];
    const nextSet = new Set<number>(nextList);
    const vehicle =
      entityId === -1 || entityId === undefined
        ? null
        : (bot.entities?.[entityId] ?? (bot.vehicle?.id === entityId ? bot.vehicle : null));
    const prevIds = new Set<number>(entityId !== undefined ? (passengersByVehicle.get(entityId) ?? []) : []);

    if (Array.isArray(vehicle?.passengers)) {
      for (const p of vehicle.passengers) if (p?.id != null) prevIds.add(p.id);
    }
    if (
      bot.entity?.id != null &&
      ((bot.vehicle && (bot.vehicle === vehicle || bot.vehicle.id === entityId)) ||
        (bot.entity.vehicle && (bot.entity.vehicle === vehicle || bot.entity.vehicle.id === entityId)))
    ) {
      prevIds.add(bot.entity.id);
    }

    if (entityId !== undefined && entityId !== -1 && nextList.length) {
      if (passengersByVehicle.has(entityId)) passengersByVehicle.delete(entityId);
      while (passengersByVehicle.size >= MAX_TRACKED_VEHICLES) {
        const oldest = passengersByVehicle.keys().next().value;
        if (oldest === undefined) break;
        passengersByVehicle.delete(oldest);
      }
      passengersByVehicle.set(entityId, new Set(nextList));
    } else if (entityId !== undefined) {
      passengersByVehicle.delete(entityId);
    }

    for (const id of prevIds) {
      if (nextSet.has(id)) continue;
      const passengerEntity = bot.entities?.[id] ?? (id === bot.entity?.id ? bot.entity : null);
      if (!passengerEntity) continue;
      if (vehicle) removePassenger(vehicle, passengerEntity);
      if (passengerEntity.vehicle && (passengerEntity.vehicle === vehicle || passengerEntity.vehicle.id === entityId)) {
        passengerEntity.vehicle = null;
      }
    }

    if (bot.entity && (bot.entity.id === undefined || !nextSet.has(bot.entity.id))) {
      clearBotVehicle(vehicle, entityId);
    }
  };

  const onEntityGone = (rawEntity: unknown) => {
    const entity = asVehicleEntity(rawEntity);
    if (!entity) return;
    if (entity.id !== undefined) passengersByVehicle.delete(entity.id);
    if (Array.isArray(entity.passengers)) {
      for (const passenger of entity.passengers) {
        if (passenger && passenger.vehicle === entity) passenger.vehicle = null;
      }
      entity.passengers.length = 0;
    }
    if (entity.vehicle) {
      removePassenger(entity.vehicle, entity);
      entity.vehicle = null;
    }
    clearBotVehicle(entity, entity.id);
  };

  const onLifecycleReset = () => {
    passengersByVehicle.clear();
  };

  onClientPacket(bot, 'set_passengers', onSetPassengers);
  bot.on?.('entityGone', onEntityGone);
  bot.on?.('login', onLifecycleReset);
  bot.on?.('respawn', onLifecycleReset);

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    installedBots.delete(bot);
    offClientPacket(bot, 'set_passengers', onSetPassengers);
    bot.off?.('entityGone', onEntityGone);
    bot.off?.('login', onLifecycleReset);
    bot.off?.('respawn', onLifecycleReset);
    passengersByVehicle.clear();
  };
  installedBots.set(bot, dispose);
  return dispose;
}

export function createGuardedPhysicsPlugin(options: GuardedPhysicsPluginOptions = {}): PhysicsPluginFn {
  const useCache = !options.skipCache && options.source === undefined && options.climbableSource === undefined;
  if (useCache && cachedCompiledPlugin) {
    for (const drift of [...cachedMineflayerDrifts, ...cachedClimbableDrifts]) {
      options.onWarning?.(drift);
    }
    return cachedCompiledPlugin;
  }

  const path = require.resolve('mineflayer/lib/plugins/physics.js');
  const original: unknown = require(path);
  const pkg = require('mineflayer/package.json') as { version?: string };
  const resolvedVersion = options.version ?? (typeof pkg?.version === 'string' ? pkg.version : null);
  const anchors = getProtocolAdapter().physicsAnchors;

  const localDrifts: ProtocolDriftEvent[] = [];
  const collectWarning = (ev: ProtocolDriftEvent) => {
    localDrifts.push(ev);
    options.onWarning?.(ev);
  };

  let compiled: unknown = original;
  let probe: PhysicsProbeResult;

  try {
    const source = (options.source ?? readFileSync(path, 'utf8')).replaceAll('\r\n', '\n');
    probe = probeMineflayerPhysicsSource(source, resolvedVersion);

    const climbablePhysics = createClimbablePhysics({
      source: options.climbableSource,
      version: options.climbableVersion,
      onWarning: collectWarning,
      skipCache: !useCache,
    });

    if (probe.status === 'drifted') {
      const drift: ProtocolDriftEvent = {
        kind: 'protocol_drift',
        target: 'mineflayer_physics',
        status: 'drifted',
        version: resolvedVersion,
        missingAnchors: [...probe.missingAnchors],
        ambiguousAnchors: [...probe.ambiguousAnchors],
        message: probe.message ?? 'unexpected Mineflayer physics lifecycle anchors',
      };
      emitDriftWarning(drift, collectWarning);
      compiled = original;
    } else if (probe.status === 'native') {
      // Upstream natively handles dismount; only recompile physics.js if climbable vine patch is needed.
      const climbableStatus = options.climbableSource !== undefined
        ? probeClimbablePhysicsSource(options.climbableSource, options.climbableVersion ?? null).status
        : cachedClimbableProbe?.status;
      if (climbableStatus === 'patched') {
        const mod: CompilableModule = new Module(path);
        if (typeof mod._compile !== 'function') {
          throw new Error('Node Module._compile unavailable');
        }
        mod.filename = path;
        mod.paths = getNodeModulePaths(dirname(path));
        const origRequire = mod.require.bind(mod);
        mod.require = ((id: string) => (id === 'prismarine-physics' ? climbablePhysics : origRequire(id))) as NodeRequire;
        mod._compile(source, path);
        compiled = mod.exports;
      } else {
        compiled = original;
      }
    } else {
      // Compile only the installed trusted module, with its own relative dependency resolution.
      const guarded = source.replace(
        anchors.mountListener,
        [
          '  let mountedState = false',
          "  bot.on('mount', () => { mountedState = true; shouldUsePhysics = false })",
          "  for (const type of ['death','respawn','login']) bot.on(type, () => { mountedState = false })",
          anchors.mountedResetStartConfiguration,
          "  bot.on('dismount', () => {",
          '    if (mountedState && bot.isAlive !== false && !bot.vehicle) shouldUsePhysics = true',
          '    mountedState = false',
          '  })',
        ].join('\n')
      );
      const mod: CompilableModule = new Module(path);
      if (typeof mod._compile !== 'function') {
        throw new Error('Node Module._compile unavailable');
      }
      mod.filename = path;
      mod.paths = getNodeModulePaths(dirname(path));
      const origRequire = mod.require.bind(mod);
      mod.require = ((id: string) => (id === 'prismarine-physics' ? climbablePhysics : origRequire(id))) as NodeRequire;
      mod._compile(guarded, path);
      compiled = mod.exports;
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    probe = {
      target: 'mineflayer_physics',
      status: 'error',
      version: resolvedVersion,
      matchedAnchors: [],
      missingAnchors: [],
      ambiguousAnchors: [],
      message: `Using unmodified Mineflayer physics: ${message}`,
    };
    const drift: ProtocolDriftEvent = {
      kind: 'protocol_drift',
      target: 'mineflayer_physics',
      status: 'error',
      version: resolvedVersion,
      missingAnchors: [],
      ambiguousAnchors: [],
      message: probe.message ?? message,
    };
    emitDriftWarning(drift, collectWarning);
    compiled = original;
  }

  const compiledFn: PhysicsPluginFn = isPhysicsPluginFn(compiled)
    ? compiled
    : isPhysicsPluginFn(original)
      ? original
      : () => undefined;

  const builtPlugin: PhysicsPluginFn = (bot: DismountBotLike, pluginOpts?: unknown) => {
    installDismountFix(bot);
    for (const drift of localDrifts) {
      bot?.emit?.('protocol_drift', drift);
    }
    return compiledFn(bot, pluginOpts);
  };

  if (useCache) {
    cachedCompiledPlugin = builtPlugin;
    cachedMineflayerProbe = probe;
    cachedMineflayerDrifts = localDrifts.filter((d) => d.target === 'mineflayer_physics');
  }
  return builtPlugin;
}
