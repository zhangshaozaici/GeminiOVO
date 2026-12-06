import { createRequire, Module } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';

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
  _client?: {
    on?(event: string, listener: (...args: unknown[]) => void): unknown;
    off?(event: string, listener: (...args: unknown[]) => void): unknown;
  } | null;
}

export type PhysicsPluginFn = (bot: DismountBotLike, options?: unknown) => unknown;

interface CompilableModule extends Module {
  _compile?: (code: string, filename: string) => void;
}

function getNodeModulePaths(from: string): string[] {
  const fn: unknown = Reflect.get(Module, '_nodeModulePaths');
  if (typeof fn !== 'function') throw new Error('Node Module._nodeModulePaths unavailable');
  return (fn as (dir: string) => string[]).call(Module, from);
}

function isPhysicsPluginFn(v: unknown): v is PhysicsPluginFn {
  return typeof v === 'function';
}

function asVehicleEntity(v: unknown): VehicleEntityLike | null {
  return v && typeof v === 'object' ? (v as VehicleEntityLike) : null;
}

const require = createRequire(import.meta.url);
const installedBots = new WeakMap<object, () => void>();
const MAX_TRACKED_VEHICLES = 256;
let plugin: PhysicsPluginFn | undefined;
let climbablePhysicsMod: unknown;

const EXTRA_CLIMBABLE_NAMES = [
  'twisting_vines',
  'twisting_vines_plant',
  'weeping_vines',
  'weeping_vines_plant',
  'cave_vines',
  'cave_vines_plant',
];

/**
 * Returns a prismarine-physics module whose `isOnLadder` includes 1.20.1 Nether/cave vines
 * alongside `ladder`, `vine`, and `scaffolding`.
 */
export function createClimbablePhysics(): unknown {
  if (climbablePhysicsMod) return climbablePhysicsMod;
  const mfRequire = createRequire(require.resolve('mineflayer/package.json'));
  const path = mfRequire.resolve('prismarine-physics');
  const original: unknown = mfRequire(path);
  try {
    const source = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
    const declAnchor = '  const scaffoldingId = blocksByName.scaffolding ? blocksByName.scaffolding.id : -1 // 1.14+';
    const checkAnchor = '    if (scaffoldingId !== -1 && block.type === scaffoldingId) { return true }';
    if (source.split(declAnchor).length !== 2 || source.split(checkAnchor).length !== 2) {
      throw new Error('unexpected prismarine-physics climbable anchors');
    }
    const patched = source
      .replace(
        declAnchor,
        `${declAnchor}\n  const extraClimbableIds = new Set(${JSON.stringify(EXTRA_CLIMBABLE_NAMES)}.map((n) => blocksByName[n]?.id).filter((id) => id != null))`
      )
      .replace(
        checkAnchor,
        `${checkAnchor}\n    if (extraClimbableIds.has(block.type)) { return true }`
      );
    const mod: CompilableModule = new Module(path);
    if (typeof mod._compile !== 'function') {
      throw new Error('Node Module._compile unavailable');
    }
    mod.filename = path;
    mod.paths = getNodeModulePaths(dirname(path));
    mod._compile(patched, path);
    climbablePhysicsMod = mod.exports;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    process.emitWarning('Using unmodified prismarine-physics: ' + message);
    climbablePhysicsMod = original;
  }
  return climbablePhysicsMod;
}

function removePassenger(vehicle: VehicleEntityLike | null | undefined, passengerEntity: VehicleEntityLike) {
  if (!vehicle || !Array.isArray(vehicle.passengers)) return;
  const idx = vehicle.passengers.indexOf(passengerEntity);
  if (idx !== -1) vehicle.passengers.splice(idx, 1);
}

/**
 * Patches Mineflayer 4.39.0 vehicle dismount gaps idempotently:
 * 1) `set_passengers` omitting the bot previously left `bot.vehicle` set without emitting `'dismount'`.
 * 2) `entityGone` is emitted on `bot`, whereas Mineflayer listened on `bot._client`.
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

  bot._client?.on?.('set_passengers', onSetPassengers);
  bot.on?.('entityGone', onEntityGone);
  bot.on?.('login', onLifecycleReset);
  bot.on?.('respawn', onLifecycleReset);

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    installedBots.delete(bot);
    bot._client?.off?.('set_passengers', onSetPassengers);
    bot.off?.('entityGone', onEntityGone);
    bot.off?.('login', onLifecycleReset);
    bot.off?.('respawn', onLifecycleReset);
    passengersByVehicle.clear();
  };
  installedBots.set(bot, dispose);
  return dispose;
}

export function createGuardedPhysicsPlugin(): PhysicsPluginFn {
  if (plugin) return plugin;
  const path = require.resolve('mineflayer/lib/plugins/physics.js');
  const original: unknown = require(path);
  let compiled: unknown;
  try {
    const source = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
    const mount = "  bot.on('mount', () => { shouldUsePhysics = false })";
    const anchors = [
      mount,
      '  let shouldUsePhysics = false',
      "bot.on('death', () => {",
      "bot.on('respawn', () => {",
      "bot.on('login', () => {",
      "bot._client.on('start_configuration', () => {",
    ];
    const pkg = require('mineflayer/package.json') as { version?: string };
    if (
      pkg.version !== '4.39.0' ||
      source.includes("bot.on('dismount'") ||
      !anchors.every((a) => source.split(a).length === 2)
    ) {
      throw new Error('unexpected Mineflayer physics version or lifecycle anchors');
    }
    // Compile only the installed trusted module, with its own relative dependency resolution.
    const guarded = source.replace(
      mount,
      [
        '  let mountedState = false',
        "  bot.on('mount', () => { mountedState = true; shouldUsePhysics = false })",
        "  for (const type of ['death','respawn','login']) bot.on(type, () => { mountedState = false })",
        "  bot._client.on('start_configuration', () => { mountedState = false })",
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
    const climbablePhysics = createClimbablePhysics();
    mod.require = ((id: string) => (id === 'prismarine-physics' ? climbablePhysics : origRequire(id))) as NodeRequire;
    mod._compile(guarded, path);
    compiled = mod.exports;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    process.emitWarning('Using unmodified Mineflayer physics: ' + message);
    compiled = original;
  }
  const compiledFn: PhysicsPluginFn = isPhysicsPluginFn(compiled)
    ? compiled
    : isPhysicsPluginFn(original)
      ? original
      : () => undefined;
  plugin = (bot: DismountBotLike, options?: unknown) => {
    installDismountFix(bot);
    return compiledFn(bot, options);
  };
  return plugin;
}
