import { Vec3 } from 'vec3';
import { ContractError, ERROR_CODES as E } from '../../contracts/index.js';

export const xyz = ({ x,y,z }) => ({ x,y,z });
export const vec = ({ x,y,z }) => new Vec3(x,y,z);
export function viewCosine(e,point) {
  const d=vec(point).minus(e.position.offset(0,e.eyeHeight??1.62,0));
  return ((-Math.sin(e.yaw)*d.x-Math.cos(e.yaw)*d.z)*Math.cos(e.pitch)+Math.sin(e.pitch)*d.y)/d.norm();
}
const aliases = new Map(Object.entries({ cave_air:'air', void_air:'air', flowing_water:'water', flowing_lava:'lava' }));
export const normalize = name => aliases.get(name) ?? name;
export const error = (code,message,hint) => new ContractError(code,message,{ hint });
export const wholeNotSent = err => { err.details={...err.details,dispatch:'notSent',wholeCallNotSent:true}; return err; };
export const interrupted = () => error(E.INTERRUPTED,'Body operation canceled.');
export const abortReason = signal => signal.reason instanceof ContractError ? signal.reason : interrupted();
export const check = signal => { if (signal.aborted) throw abortReason(signal); };
export const WINDOW_BLOCKS=new Set([
  'crafting_table','furnace','blast_furnace','smoker',
  'chest','trapped_chest','ender_chest','barrel','shulker_box',
  'hopper','dropper','dispenser',
  'anvil','chipped_anvil','damaged_anvil',
  'enchanting_table','brewing_stand','loom','cartography_table',
  'grindstone','smithing_table','stonecutter','beacon',
]);
export const isWindowBlock=name=>Boolean(name && (WINDOW_BLOCKS.has(name) || name.endsWith('_shulker_box')));
const INTERACTIVE_BLOCKS=new Set([
  'lever','bell','note_block','repeater','comparator','daylight_detector','lectern',
  'respawn_anchor','composter','cauldron','water_cauldron','lava_cauldron','powder_snow_cauldron',
  'jukebox','flower_pot','cake','campfire','soul_campfire','candle','candle_cake',
  'beehive','bee_nest','chiseled_bookshelf','decorated_pot','sweet_berry_bush',
  'cave_vines','cave_vines_plant','lodestone','dragon_egg',
  'command_block','repeating_command_block','chain_command_block','structure_block','jigsaw',
]);
const NON_INTERACTIVE_EXCEPTIONS=new Set(['iron_door','iron_trapdoor']);
const INTERACTIVE_BLOCK_SUFFIX_RE=/_(shulker_box|door|trapdoor|fence_gate|button|bed|candle|candle_cake|sign)$/;
export function isInteractiveBlock(name,{ includeIronDoors=false }={}) {
  if (!name) return false;
  if (!includeIronDoors && NON_INTERACTIVE_EXCEPTIONS.has(name)) return false;
  if (isWindowBlock(name) || INTERACTIVE_BLOCKS.has(name)) return true;
  return INTERACTIVE_BLOCK_SUFFIX_RE.test(name) || name.startsWith('potted_');
}

export function toWorldAge(age) {
  if (typeof age==='bigint') return Number(age);
  if (typeof age==='number' && Number.isFinite(age)) return age;
  if (Array.isArray(age) && age.length===2) {
    return Number(BigInt.asIntN(64,(BigInt(age[0])<<32n)|BigInt(age[1]>>>0)));
  }
  return null;
}

export function computeAttributeValue(prop) {
  if (typeof prop?.value!=='number' || !Number.isFinite(prop.value)) return null;
  const mods=Array.isArray(prop.modifiers) ? prop.modifiers : [];
  return (prop.value+mods.filter(m=>m.operation===0).reduce((n,m)=>n+m.amount,0))*
    (1+mods.filter(m=>m.operation===1).reduce((n,m)=>n+m.amount,0))*
    mods.filter(m=>m.operation===2).reduce((n,m)=>n*(1+m.amount),1);
}

export function damageKinds(codec) {
  const list=codec?.value?.['minecraft:damage_type']?.value?.value?.value?.value;
  return new Map((Array.isArray(list)?list:[]).map(entry=>[entry.id?.value,entry.name?.value?.replace(/^minecraft:/,'')]));
}
export const sourceId=encoded=>Number.isInteger(encoded)&&encoded>0?encoded-1:null;

// Cancel the caller's wait, without misrepresenting a still-running library promise as stopped.
export function abortable(promise,signal) {
  return new Promise((resolve,reject) => {
    const abort = () => reject(abortReason(signal));
    signal.addEventListener('abort',abort,{ once:true });
    Promise.resolve(promise).then(resolve,reject).finally(() => signal.removeEventListener('abort',abort));
    if (signal.aborted) abort();
  });
}
