import { createRequire, Module } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';

const require=createRequire(import.meta.url);
const installedBots=new WeakMap<object, () => void>();
const MAX_TRACKED_VEHICLES=256;
let plugin: any;
let climbablePhysicsMod: any;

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
export function createClimbablePhysics() {
  if (climbablePhysicsMod) return climbablePhysicsMod;
  const mfRequire = createRequire(require.resolve('mineflayer/package.json'));
  const path = mfRequire.resolve('prismarine-physics');
  const original = mfRequire(path);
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
    const mod = new Module(path);
    mod.filename = path;
    mod.paths = (Module as any)._nodeModulePaths(dirname(path));
    (mod as any)._compile(patched, path);
    climbablePhysicsMod = mod.exports;
  } catch (err: any) {
    process.emitWarning('Using unmodified prismarine-physics: ' + err.message);
    climbablePhysicsMod = original;
  }
  return climbablePhysicsMod;
}

function removePassenger(vehicle: any, passengerEntity: any) {
  if (!vehicle || !Array.isArray(vehicle.passengers)) return;
  const idx=vehicle.passengers.indexOf(passengerEntity);
  if (idx!==-1) vehicle.passengers.splice(idx,1);
}

/**
 * Patches Mineflayer 4.39.0 vehicle dismount gaps idempotently:
 * 1) `set_passengers` omitting the bot previously left `bot.vehicle` set without emitting `'dismount'`.
 * 2) `entityGone` is emitted on `bot`, whereas Mineflayer listened on `bot._client`.
 */
export function installDismountFix(bot: any): () => void {
  if (!bot || typeof bot !== 'object') return () => {};
  const existingDispose = installedBots.get(bot);
  if (existingDispose) return existingDispose;
  const passengersByVehicle=new Map<any, Set<any>>();

  const clearBotVehicle=(vehicle: any,entityId: any)=>{
    const matches=bot.vehicle && (bot.vehicle===vehicle || (entityId!=null && bot.vehicle.id===entityId));
    if (!matches) return;
    const originalVehicle=bot.vehicle;
    bot.vehicle=null;
    if (bot.entity?.vehicle===originalVehicle || (vehicle && bot.entity?.vehicle===vehicle)) {
      bot.entity.vehicle=null;
    }
    bot.emit?.('dismount',originalVehicle);
  };

  const onSetPassengers=({ entityId, passengers }: Record<string, any>={})=>{
    const nextList=Array.isArray(passengers) ? passengers : [];
    const nextSet=new Set(nextList);
    const vehicle=entityId===-1 ? null : (bot.entities?.[entityId] ?? (bot.vehicle?.id===entityId ? bot.vehicle : null));
    const prevIds=new Set(passengersByVehicle.get(entityId) ?? []);

    if (Array.isArray(vehicle?.passengers)) {
      for (const p of vehicle.passengers) if (p?.id!=null) prevIds.add(p.id);
    }
    if (bot.entity?.id!=null && (
      (bot.vehicle && (bot.vehicle===vehicle || bot.vehicle.id===entityId)) ||
      (bot.entity.vehicle && (bot.entity.vehicle===vehicle || bot.entity.vehicle.id===entityId))
    )) {
      prevIds.add(bot.entity.id);
    }

    if (entityId!==-1 && nextList.length) {
      if (passengersByVehicle.has(entityId)) passengersByVehicle.delete(entityId);
      while (passengersByVehicle.size>=MAX_TRACKED_VEHICLES) {
        const oldest=passengersByVehicle.keys().next().value;
        if (oldest===undefined) break;
        passengersByVehicle.delete(oldest);
      }
      passengersByVehicle.set(entityId,new Set(nextList));
    } else {
      passengersByVehicle.delete(entityId);
    }

    for (const id of prevIds) {
      if (nextSet.has(id)) continue;
      const passengerEntity=bot.entities?.[id] ?? (id===bot.entity?.id ? bot.entity : null);
      if (!passengerEntity) continue;
      if (vehicle) removePassenger(vehicle,passengerEntity);
      if (passengerEntity.vehicle && (passengerEntity.vehicle===vehicle || passengerEntity.vehicle.id===entityId)) {
        passengerEntity.vehicle=null;
      }
    }

    if (bot.entity && !nextSet.has(bot.entity.id)) {
      clearBotVehicle(vehicle,entityId);
    }
  };

  const onEntityGone=(entity: any)=>{
    if (!entity) return;
    passengersByVehicle.delete(entity.id);
    if (Array.isArray(entity.passengers)) {
      for (const passenger of entity.passengers) {
        if (passenger && passenger.vehicle===entity) passenger.vehicle=null;
      }
      entity.passengers.length=0;
    }
    if (entity.vehicle) {
      removePassenger(entity.vehicle,entity);
      entity.vehicle=null;
    }
    clearBotVehicle(entity,entity.id);
  };

  const onLifecycleReset=()=>{ passengersByVehicle.clear(); };

  bot._client?.on?.('set_passengers',onSetPassengers);
  bot.on?.('entityGone',onEntityGone);
  bot.on?.('login',onLifecycleReset);
  bot.on?.('respawn',onLifecycleReset);

  let disposed=false;
  const dispose=()=>{
    if (disposed) return;
    disposed=true;
    installedBots.delete(bot);
    bot._client?.off?.('set_passengers',onSetPassengers);
    bot.off?.('entityGone',onEntityGone);
    bot.off?.('login',onLifecycleReset);
    bot.off?.('respawn',onLifecycleReset);
    passengersByVehicle.clear();
  };
  installedBots.set(bot,dispose);
  return dispose;
}

export function createGuardedPhysicsPlugin() {
  if (plugin) return plugin;
  const path=require.resolve('mineflayer/lib/plugins/physics.js'), original=require(path);
  let compiled;
  try {
    const source=readFileSync(path,'utf8').replaceAll('\r\n','\n');
    const mount="  bot.on('mount', () => { shouldUsePhysics = false })";
    const anchors=[mount,'  let shouldUsePhysics = false',"bot.on('death', () => {","bot.on('respawn', () => {",
      "bot.on('login', () => {","bot._client.on('start_configuration', () => {"];
    if (require('mineflayer/package.json').version!=='4.39.0' || source.includes("bot.on('dismount'") ||
      !anchors.every(a=>source.split(a).length===2)) throw new Error('unexpected Mineflayer physics version or lifecycle anchors');
    // Compile only the installed trusted module, with its own relative dependency resolution.
    const guarded=source.replace(mount,[
      '  let mountedState = false',
      "  bot.on('mount', () => { mountedState = true; shouldUsePhysics = false })",
      "  for (const type of ['death','respawn','login']) bot.on(type, () => { mountedState = false })",
      "  bot._client.on('start_configuration', () => { mountedState = false })",
      "  bot.on('dismount', () => {",
      '    if (mountedState && bot.isAlive !== false && !bot.vehicle) shouldUsePhysics = true',
      '    mountedState = false',
      '  })'
    ].join('\n'));
    const mod=new Module(path);
    mod.filename=path; mod.paths=(Module as any)._nodeModulePaths(dirname(path));
    const origRequire=mod.require.bind(mod);
    const climbablePhysics=createClimbablePhysics();
    mod.require=id=>id==='prismarine-physics' ? climbablePhysics : origRequire(id);
    (mod as any)._compile(guarded,path);
    compiled=mod.exports;
  } catch (err: any) {
    process.emitWarning('Using unmodified Mineflayer physics: '+err.message);
    compiled=original;
  }
  plugin=(bot: any,options: any)=>{
    installDismountFix(bot);
    return compiled(bot,options);
  };
  return plugin;
}
