import { Vec3 } from 'vec3';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';

export const xyz = ({ x,y,z }: any) => ({ x,y,z });
export const vec = ({ x,y,z }: any) => new Vec3(x,y,z);
export function viewCosine(e: any,point: any) {
  const d=vec(point).minus(e.position.offset(0,e.eyeHeight??1.62,0));
  return ((-Math.sin(e.yaw)*d.x-Math.cos(e.yaw)*d.z)*Math.cos(e.pitch)+Math.sin(e.pitch)*d.y)/d.norm();
}
const aliases = new Map(Object.entries({ cave_air:'air', void_air:'air', flowing_water:'water', flowing_lava:'lava' }));
export const normalize = (name: any) => aliases.get(name) ?? name;
export const error = (code: any,message: any,hint?: any) => new ContractError(code,message,{ hint });
export const wholeNotSent = (err: any) => { err.details={...err.details,dispatch:'notSent',wholeCallNotSent:true}; return err; };
export const interrupted = () => error(E.INTERRUPTED,'Body operation canceled.');
export const abortReason = (signal: any) => signal.reason instanceof ContractError ? signal.reason : interrupted();
export const check = (signal: any) => { if (signal.aborted) throw abortReason(signal); };
export const WINDOW_BLOCKS=new Set([
  'crafting_table','furnace','blast_furnace','smoker',
  'chest','trapped_chest','ender_chest','barrel','shulker_box',
  'hopper','dropper','dispenser',
  'anvil','chipped_anvil','damaged_anvil',
  'enchanting_table','brewing_stand','loom','cartography_table',
  'grindstone','smithing_table','stonecutter','beacon',
]);
export const isWindowBlock=(name: any)=>Boolean(name && (WINDOW_BLOCKS.has(name) || name.endsWith('_shulker_box')));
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
export function isInteractiveBlock(name: any,{ includeIronDoors=false }={}) {
  if (!name) return false;
  if (!includeIronDoors && NON_INTERACTIVE_EXCEPTIONS.has(name)) return false;
  if (isWindowBlock(name) || INTERACTIVE_BLOCKS.has(name)) return true;
  return INTERACTIVE_BLOCK_SUFFIX_RE.test(name) || name.startsWith('potted_');
}

export function toWorldAge(age: any) {
  if (typeof age==='bigint') return Number(age);
  if (typeof age==='number' && Number.isFinite(age)) return age;
  if (Array.isArray(age) && age.length===2) {
    return Number(BigInt.asIntN(64,(BigInt(age[0])<<32n)|BigInt(age[1]>>>0)));
  }
  return null;
}

export function computeAttributeValue(prop: any) {
  if (typeof prop?.value!=='number' || !Number.isFinite(prop.value)) return null;
  const mods=Array.isArray(prop.modifiers) ? prop.modifiers : [];
  return (prop.value+mods.filter((m: any)=>m.operation===0).reduce((n: any,m: any)=>n+m.amount,0))*
    (1+mods.filter((m: any)=>m.operation===1).reduce((n: any,m: any)=>n+m.amount,0))*
    mods.filter((m: any)=>m.operation===2).reduce((n: any,m: any)=>n*(1+m.amount),1);
}

export function damageKinds(codec: any) {
  const list=codec?.value?.['minecraft:damage_type']?.value?.value?.value?.value;
  return new Map((Array.isArray(list)?list:[]).map(entry=>[entry.id?.value,entry.name?.value?.replace(/^minecraft:/,'')]));
}
export const sourceId=(encoded: any)=>Number.isInteger(encoded)&&encoded>0?encoded-1:null;

// Cancel the caller's wait, without misrepresenting a still-running library promise as stopped.
export function abortable(promise: any,signal: any) {
  return new Promise((resolve,reject) => {
    const abort = () => reject(abortReason(signal));
    signal.addEventListener('abort',abort,{ once:true });
    Promise.resolve(promise).then(resolve,reject).finally(() => signal.removeEventListener('abort',abort));
    if (signal.aborted) abort();
  });
}


export const meleeTypes=new Set(['player_attack']);
const axes=['x','y','z'];
export const point=(p: any)=>p && axes.every(k=>Number.isFinite(p[k])) ? { x:Number(p.x), y:Number(p.y), z:Number(p.z) } : null;
export const dimensionName=(name: any)=>typeof name==='string' && name ? name.replace(/^minecraft:/,'') : null;
export const deathHint=(pos: any,dimension: any,at: any,source: any)=>({pos,dimension,at,source,hintOnly:true});
export const samePoint=(a: any,b: any)=>Boolean(a && b && a.x===b.x && a.y===b.y && a.z===b.z);
export const withCount=(item: any,count: any)=>count>0?{...item,count}:null;
export const STONE_CLASS_BLOCKS=new Set(['stone','deepslate','granite','diorite','andesite','tuff']);
export const DIRT_CLASS_BLOCKS=new Set(['dirt','grass_block','podzol','mycelium','coarse_dirt','rooted_dirt']);
export const SAND_CLASS_BLOCKS=new Set(['sand','red_sand','gravel']);
export const changedDigTarget=(block: any,expected: any)=>!block ? 'unloaded'
  : ['air','cave_air','void_air'].includes(normalize(block.name)) ? 'air'
  : expected && normalize(block.name)!==expected ? 'target_changed' : null;
export const HAZARDOUS_DIG_BLOCKS=new Set(['lava','flowing_lava','fire','soul_fire','magma_block','cactus','sweet_berry_bush','wither_rose','powder_snow']);
export const PROCESSING_CONTAINERS=new Set(['furnace','blast_furnace','smoker']);
export const DRAINING_CONTAINERS=new Set(['hopper']);
export const NEAR_WORLD_MUTATION_RADIUS=26;
export const NEAR_CHUNK_MUTATION_RADIUS=2;
export const SHIELD_REBLOCK_COOLDOWN_MS=600;
export const VITAL_TRAPPED_THROTTLE_MS=2000;
export const DIG_CLICK_TIMEOUT=500;
export const ROUTINE_REFLEX_INTERVAL_MS=220;
export const COSMETIC_GAZE_MAX_STEP_RAD=0.28;
export const COSMETIC_GAZE_TTL_MS=2500;
export const dayPhaseFromTime=(rawTod: any)=>{
  if (!Number.isFinite(rawTod)) return null;
  const tod=((rawTod%24000)+24000)%24000;
  return tod<1000||tod>=23000 ? 'dawn' : tod<12000 ? 'day' : tod<13000 ? 'dusk' : 'night';
};
export const computeLoadedChunkRadius=(bot: any,pos: any,s: any=null)=>{
  const world=bot?.world;
  if (!world || typeof world.getColumn!=='function' || !pos) return null;
  const bcx=Math.floor(pos.x/16), bcz=Math.floor(pos.z/16);
  const seq=s?.chunkEventSeq ?? 0;
  const cached=s?.loadedChunkRadiusCache;
  if (cached && cached.world===world && cached.bcx===bcx && cached.bcz===bcz && cached.seq===seq) {
    return cached.radius;
  }
  if (!world.getColumn(bcx,bcz)) {
    if (s) s.loadedChunkRadiusCache={ world,bcx,bcz,seq,radius:null };
    return null;
  }
  let radius=0;
  for (let r=1;r<=24;r++) {
    let full=true;
    for (let d=-r;d<=r;d++) {
      if (!world.getColumn(bcx+d,bcz-r) || !world.getColumn(bcx+d,bcz+r) ||
          !world.getColumn(bcx-r,bcz+d) || !world.getColumn(bcx+r,bcz+d)) {
        full=false;
        break;
      }
    }
    if (!full) break;
    radius=r;
  }
  if (s) s.loadedChunkRadiusCache={ world,bcx,bcz,seq,radius };
  return radius;
};
export const lookAngles=(e: any,p: any)=>{
  const dx=p.x-e.position.x, dz=p.z-e.position.z, dy=p.y-e.position.y-(e.eyeHeight??1.62);
  return [Math.atan2(-dx,-dz),Math.atan2(dy,Math.hypot(dx,dz))];
};
export const inventoryFull=()=>wholeNotSent(new ContractError(E.BODY_BUSY,'The player inventory cannot fit the output.',
  {details:{reason:'inventory_full'}}));
export const regionOf=(pos: any)=>axes.map(k=>Math.floor(pos[k]/4)).join(',');
export function resetAir(s: any) {
  s.ownOxygenLevel=null;
  s.airSupply=null;
  s.suppressForeignBreath=null;
  if (s.bot) s.bot.oxygenLevel=null;
}
export const switchedHazard=(hazard: any,current: any)=>new ContractError(E.NO_PATH,'Vital escape changed to '+current+'.',
  {details:{reason:'hazard_switched',hazard,switchedHazard:current}});
export function recipeInventory(recipe: any,item: any,count: any,registry: any,returns: any) {
  const named=(entries: any)=>entries.flatMap((i: any)=>{
    const name=registry.items[i?.id]?.name;
    return name?[{name,count:Math.abs(i.count||1),...(i.metadata && {metadata:i.metadata})}]:[];
  });
  const cost=named(recipe.inShape?.flat() ?? recipe.ingredients ?? recipe.delta.filter((d: any)=>d.count<0));
  const outputId=recipe.result.id??registry.itemsByName[item]?.id;
  const remaining=recipe.outShape ? named(recipe.outShape.flat()) : named(recipe.delta.filter((d: any)=>d.count>0)
    .map((d: any)=>({...d,count:d.count-(d.id===outputId?recipe.result.count:0)})).filter((d: any)=>d.count>0));
  return {cost,item:{name:item,...(recipe.result.metadata && {metadata:recipe.result.metadata})},
    yield:recipe.result.count,count,returns:returns??remaining};
}
export function dispatchInput(ctx: any,send: any) {
  ctx.guard();
  if (ctx && typeof ctx==='object') {
    ctx._dispatched=true;
    ctx._onDispatched?.();
  }
  const result=send();
  if (result!==false) {
    ctx.markFirstInput?.();
    ctx.mutationRecord?.markInput?.();
  }
  return result;
}
export async function waitForDriverCondition(
  op: { guard: () => void; signal: AbortSignal },
  checkFn: () => boolean,
  timeoutMs: number,
  events: ReadonlyArray<readonly [unknown, string]>,
): Promise<boolean> {
  const { guard, signal } = op;
  if (checkFn()) return true;
  if (timeoutMs <= 0) return false;
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => { cleanup(); resolve(); };
    const onAbort = () => { cleanup(); reject(abortReason(signal)); };
    const evaluate = () => { if (signal.aborted) onAbort(); else if (checkFn()) done(); };
    const unsubs: Array<() => void> = [];
    const listen = (emitter: unknown, ev: string) => {
      const target = emitter as { on?: (e: string, fn: () => void) => void; off?: (e: string, fn: () => void) => void } | null;
      if (!target || typeof target.on !== 'function' || typeof target.off !== 'function') return;
      target.on(ev, evaluate);
      unsubs.push(() => target.off!(ev, evaluate));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      for (const off of unsubs) off();
    };
    for (const [emitter, ev] of events) listen(emitter, ev);
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(done, timeoutMs);
    if (signal.aborted) onAbort();
  });
  guard();
  return checkFn();
}

export function isDriverProtectedCell(
  host: {
    blockPolicy?: { isProtected?: (args: { worldProfile?: string; dimension: unknown; pos: { x: number; y: number; z: number } }) => boolean } | null;
    profile?: { name?: string } | null;
    navigationPort?: { blockPolicy?: { isProtected?: (args: { worldProfile?: string; dimension: unknown; pos: { x: number; y: number; z: number } }) => boolean } | null; profile?: string } | null;
  },
  pos: { x: number; y: number; z: number },
  dimension: unknown,
): boolean {
  const c = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
  if (host.blockPolicy?.isProtected?.({ worldProfile: host.profile?.name, dimension, pos: c })) return true;
  const portPolicy = host.navigationPort?.blockPolicy;
  const portProfile = host.navigationPort?.profile ?? host.profile?.name;
  return Boolean(portPolicy?.isProtected?.({ worldProfile: portProfile, dimension, pos: c }));
}

export function getAuthoritativeItems<T extends { slot: number; name: string }>(
  ledger: { item: (slot: number) => { name?: string } | null | undefined },
  bot: { inventory: { slots: Array<T | null | undefined> } },
  start = 9,
  end = 46,
): T[] {
  return bot.inventory.slots.slice(start, end).filter((i): i is T => Boolean(i && ledger.item(i.slot)?.name === i.name));
}

export function preserveOrAnnotateAbort(signal: any,op: any,err: any) {
  if (err instanceof ContractError && (err.details as any)?.dispatch) return err;
  const base=abortReason(signal);
  const existingDispatch=err?.details?.dispatch;
  const hasWritten=op?._trackMutationOnly ? Boolean(op._mutated) : Boolean(op?._mutated || op?._dispatched);
  const dispatch=existingDispatch ?? (hasWritten ? 'sent' : 'notSent');
  const effects=dispatch==='notSent' ? FX.CONFIRMED : FX.UNKNOWN;
  return new ContractError(base.code,base.message,{
    hint:base.hint,
    details:{
      ...(err?.details && typeof err.details==='object' ? err.details : {}),
      ...(base.details && typeof base.details==='object' ? base.details : {}),
      dispatch,
      effects,
    },
  });
}
