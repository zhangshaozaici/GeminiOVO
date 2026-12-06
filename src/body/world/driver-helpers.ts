import { Vec3 } from 'vec3';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import type {
  AbortOpLike,
  AirResetStateLike,
  DeathHint,
  DispatchContextLike,
  LoadedChunkBotLike,
  LoadedChunkCacheState,
  LookAnglesEntityLike,
  LookEntityLike,
  RecipeIngredientEntry,
  RecipeInventoryPlan,
  RecipeItemEntry,
  RecipeLike,
  RecipeRegistryLike,
  Vec3Like,
} from './types.js';

export const xyz = ({ x, y, z }: Vec3Like): { x: number; y: number; z: number } => ({ x, y, z });
export const vec = ({ x, y, z }: Vec3Like): Vec3 => new Vec3(x, y, z);

export function viewCosine(e: LookEntityLike, point: Vec3Like): number {
  const eyePos = typeof e.position.offset === 'function'
    ? e.position.offset(0, e.eyeHeight ?? 1.62, 0)
    : new Vec3(e.position.x, e.position.y + (e.eyeHeight ?? 1.62), e.position.z);
  const d = vec(point).minus(vec(eyePos));
  return ((-Math.sin(e.yaw) * d.x - Math.cos(e.yaw) * d.z) * Math.cos(e.pitch) + Math.sin(e.pitch) * d.y) / d.norm();
}

const aliases = new Map(Object.entries({ cave_air: 'air', void_air: 'air', flowing_water: 'water', flowing_lava: 'lava' }));

export function normalize(name: string): string;
export function normalize(name: string | null | undefined): string | null | undefined;
export function normalize(name: string | null | undefined): string | null | undefined {
  return typeof name === 'string' ? (aliases.get(name) ?? name) : name;
}

export const error = (
  code: string,
  message: string,
  hint?: string | Record<string, unknown> | null,
): ContractError =>
  typeof hint === 'object' && hint !== null
    ? new ContractError(code, message, { details: hint })
    : new ContractError(code, message, { hint: hint ?? null });

export function wholeNotSent<T>(err: T): T {
  if (err && typeof err === 'object') {
    const rec = err as { details?: unknown };
    const prev = rec.details && typeof rec.details === 'object' ? (rec.details as Record<string, unknown>) : {};
    rec.details = { ...prev, dispatch: 'notSent', wholeCallNotSent: true };
  }
  return err;
}

export const interrupted = (): ContractError => error(E.INTERRUPTED, 'Body operation canceled.');
export const abortReason = (signal: AbortSignal): ContractError =>
  signal.reason instanceof ContractError ? signal.reason : interrupted();
export const check = (signal: AbortSignal): void => {
  if (signal.aborted) throw abortReason(signal);
};

export const WINDOW_BLOCKS = new Set([
  'crafting_table', 'furnace', 'blast_furnace', 'smoker',
  'chest', 'trapped_chest', 'ender_chest', 'barrel', 'shulker_box',
  'hopper', 'dropper', 'dispenser',
  'anvil', 'chipped_anvil', 'damaged_anvil',
  'enchanting_table', 'brewing_stand', 'loom', 'cartography_table',
  'grindstone', 'smithing_table', 'stonecutter', 'beacon',
]);

export const isWindowBlock = (name: string | null | undefined): boolean =>
  Boolean(name && (WINDOW_BLOCKS.has(name) || name.endsWith('_shulker_box')));

const INTERACTIVE_BLOCKS = new Set([
  'lever', 'bell', 'note_block', 'repeater', 'comparator', 'daylight_detector', 'lectern',
  'respawn_anchor', 'composter', 'cauldron', 'water_cauldron', 'lava_cauldron', 'powder_snow_cauldron',
  'jukebox', 'flower_pot', 'cake', 'campfire', 'soul_campfire', 'candle', 'candle_cake',
  'beehive', 'bee_nest', 'chiseled_bookshelf', 'decorated_pot', 'sweet_berry_bush',
  'cave_vines', 'cave_vines_plant', 'lodestone', 'dragon_egg',
  'command_block', 'repeating_command_block', 'chain_command_block', 'structure_block', 'jigsaw',
]);
const NON_INTERACTIVE_EXCEPTIONS = new Set(['iron_door', 'iron_trapdoor']);
const INTERACTIVE_BLOCK_SUFFIX_RE = /_(shulker_box|door|trapdoor|fence_gate|button|bed|candle|candle_cake|sign)$/;

export function isInteractiveBlock(name: string | null | undefined, { includeIronDoors = false }: { includeIronDoors?: boolean } = {}): boolean {
  if (!name) return false;
  if (!includeIronDoors && NON_INTERACTIVE_EXCEPTIONS.has(name)) return false;
  if (isWindowBlock(name) || INTERACTIVE_BLOCKS.has(name)) return true;
  return INTERACTIVE_BLOCK_SUFFIX_RE.test(name) || name.startsWith('potted_');
}

export function toWorldAge(age: unknown): number | null {
  if (typeof age === 'bigint') return Number(age);
  if (typeof age === 'number' && Number.isFinite(age)) return age;
  if (Array.isArray(age) && age.length === 2 && typeof age[0] === 'number' && typeof age[1] === 'number') {
    return Number(BigInt.asIntN(64, (BigInt(age[0]) << 32n) | BigInt(age[1] >>> 0)));
  }
  return null;
}

export function computeAttributeValue(prop: unknown): number | null {
  if (!prop || typeof prop !== 'object' || !('value' in prop) || typeof prop.value !== 'number' || !Number.isFinite(prop.value)) return null;
  const mods = 'modifiers' in prop && Array.isArray(prop.modifiers) ? prop.modifiers : [];
  let add0 = 0;
  let add1 = 0;
  let mul2 = 1;
  for (const m of mods) {
    if (!m || typeof m.amount !== 'number') continue;
    if (m.operation === 0) add0 += m.amount;
    else if (m.operation === 1) add1 += m.amount;
    else if (m.operation === 2) mul2 *= 1 + m.amount;
  }
  return (prop.value + add0) * (1 + add1) * mul2;
}

function readNestedProp(obj: unknown, key: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  return (obj as Record<string, unknown>)[key];
}

export function damageKinds(codec: unknown): Map<number, string> {
  const list = readNestedProp(
    readNestedProp(
      readNestedProp(
        readNestedProp(
          readNestedProp(readNestedProp(codec, 'value'), 'minecraft:damage_type'),
          'value',
        ),
        'value',
      ),
      'value',
    ),
    'value',
  );
  const out = new Map<number, string>();
  if (!Array.isArray(list)) return out;
  for (const entry of list) {
    const id = readNestedProp(readNestedProp(entry, 'id'), 'value');
    const rawName = readNestedProp(readNestedProp(entry, 'name'), 'value');
    if (typeof id === 'number' && typeof rawName === 'string') {
      out.set(id, rawName.replace(/^minecraft:/, ''));
    }
  }
  return out;
}

export const sourceId = (encoded: unknown): number | null =>
  typeof encoded === 'number' && Number.isInteger(encoded) && encoded > 0 ? encoded - 1 : null;

// Cancel the caller's wait, without misrepresenting a still-running library promise as stopped.
export function abortable<T>(promise: PromiseLike<T> | T, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(abortReason(signal));
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

export const meleeTypes = new Set(['player_attack']);
const axes = ['x', 'y', 'z'] as const;

export const point = (p: unknown): { x: number; y: number; z: number } | null => {
  if (!p || typeof p !== 'object') return null;
  const rec = p as Partial<Record<(typeof axes)[number], unknown>>;
  if (!axes.every((k) => typeof rec[k] === 'number' && Number.isFinite(rec[k]))) return null;
  return { x: Number(rec.x), y: Number(rec.y), z: Number(rec.z) };
};

export const dimensionName = (name: unknown): string | null =>
  typeof name === 'string' && name ? name.replace(/^minecraft:/, '') : null;

export const deathHint = (
  pos: Vec3Like | null | undefined,
  dimension: string | null | undefined,
  at: number | null,
  source: string | null | undefined,
): DeathHint => ({ pos, dimension, at, source, hintOnly: true });

export const samePoint = (a: Partial<Vec3Like> | null | undefined, b: Partial<Vec3Like> | null | undefined): boolean =>
  Boolean(a && b && a.x === b.x && a.y === b.y && a.z === b.z);

export const withCount = <T extends object>(item: T, count: number): (T & { count: number }) | null =>
  count > 0 ? { ...item, count } : null;

export const STONE_CLASS_BLOCKS = new Set<string | null | undefined>(['stone', 'deepslate', 'granite', 'diorite', 'andesite', 'tuff']);
export const DIRT_CLASS_BLOCKS = new Set<string | null | undefined>(['dirt', 'grass_block', 'podzol', 'mycelium', 'coarse_dirt', 'rooted_dirt']);
export const SAND_CLASS_BLOCKS = new Set<string | null | undefined>(['sand', 'red_sand', 'gravel']);

export const changedDigTarget = (
  block: { name?: string | null } | null | undefined,
  expected?: string | null,
): 'unloaded' | 'air' | 'target_changed' | null => {
  if (!block) return 'unloaded';
  const norm = normalize(block.name);
  if (norm != null && ['air', 'cave_air', 'void_air'].includes(norm)) return 'air';
  if (expected && norm !== expected) return 'target_changed';
  return null;
};

export const HAZARDOUS_DIG_BLOCKS = new Set<string | null | undefined>(['lava', 'flowing_lava', 'fire', 'soul_fire', 'magma_block', 'cactus', 'sweet_berry_bush', 'wither_rose', 'powder_snow']);
export const PROCESSING_CONTAINERS = new Set(['furnace', 'blast_furnace', 'smoker']);
export const DRAINING_CONTAINERS = new Set(['hopper']);
export const NEAR_WORLD_MUTATION_RADIUS = 26;
export const NEAR_CHUNK_MUTATION_RADIUS = 2;
export const SHIELD_REBLOCK_COOLDOWN_MS = 600;
export const VITAL_TRAPPED_THROTTLE_MS = 2000;
export const DIG_CLICK_TIMEOUT = 500;
export const ROUTINE_REFLEX_INTERVAL_MS = 220;
export const COSMETIC_GAZE_MAX_STEP_RAD = 0.28;
export const COSMETIC_GAZE_TTL_MS = 2500;

export const dayPhaseFromTime = (rawTod: unknown): 'dawn' | 'day' | 'dusk' | 'night' | null => {
  if (typeof rawTod !== 'number' || !Number.isFinite(rawTod)) return null;
  const tod = ((rawTod % 24000) + 24000) % 24000;
  return tod < 1000 || tod >= 23000 ? 'dawn' : tod < 12000 ? 'day' : tod < 13000 ? 'dusk' : 'night';
};

export const computeLoadedChunkRadius = (
  bot: LoadedChunkBotLike | null | undefined,
  pos: Vec3Like | null | undefined,
  s: LoadedChunkCacheState | null = null,
): number | null => {
  const world = bot?.world;
  if (!world || typeof world.getColumn !== 'function' || !pos) return null;
  const bcx = Math.floor(pos.x / 16);
  const bcz = Math.floor(pos.z / 16);
  const seq = s?.chunkEventSeq ?? 0;
  const cached = s?.loadedChunkRadiusCache;
  if (cached && cached.world === world && cached.bcx === bcx && cached.bcz === bcz && cached.seq === seq) {
    return cached.radius;
  }
  if (!world.getColumn(bcx, bcz)) {
    if (s) s.loadedChunkRadiusCache = { world, bcx, bcz, seq, radius: null };
    return null;
  }
  let radius = 0;
  for (let r = 1; r <= 24; r++) {
    let full = true;
    for (let d = -r; d <= r; d++) {
      if (!world.getColumn(bcx + d, bcz - r) || !world.getColumn(bcx + d, bcz + r) ||
          !world.getColumn(bcx - r, bcz + d) || !world.getColumn(bcx + r, bcz + d)) {
        full = false;
        break;
      }
    }
    if (!full) break;
    radius = r;
  }
  if (s) s.loadedChunkRadiusCache = { world, bcx, bcz, seq, radius };
  return radius;
};

export const lookAngles = (e: LookAnglesEntityLike, p: Vec3Like): [number, number] => {
  const dx = p.x - e.position.x;
  const dz = p.z - e.position.z;
  const dy = p.y - e.position.y - (e.eyeHeight ?? 1.62);
  return [Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz))];
};

export const inventoryFull = (): ContractError =>
  wholeNotSent(new ContractError(E.BODY_BUSY, 'The player inventory cannot fit the output.', {
    details: { reason: 'inventory_full' },
  }));

export const regionOf = (pos: Vec3Like): string => axes.map((k) => Math.floor(pos[k] / 4)).join(',');

export function resetAir(s: AirResetStateLike): void {
  s.ownOxygenLevel = null;
  s.airSupply = null;
  s.suppressForeignBreath = null;
  if (s.bot) s.bot.oxygenLevel = null;
}

export const switchedHazard = (hazard: string | null | undefined, current: string | null | undefined): ContractError =>
  new ContractError(E.NO_PATH, 'Vital escape changed to ' + current + '.', {
    details: { reason: 'hazard_switched', hazard, switchedHazard: current },
  });

export function recipeInventory(
  recipe: RecipeLike,
  item: string,
  count: number,
  registry: RecipeRegistryLike,
  returns?: RecipeItemEntry[] | null,
): RecipeInventoryPlan {
  const named = (entries: ReadonlyArray<RecipeIngredientEntry | null | undefined>): RecipeItemEntry[] =>
    entries.flatMap((i) => {
      const name = i?.id != null ? registry.items[i.id]?.name : undefined;
      return name
        ? [{ name, count: Math.abs(i?.count || 1), ...(i?.metadata ? { metadata: i.metadata } : {}) }]
        : [];
    });
  const inShapeFlat = recipe.inShape
    ? recipe.inShape.flatMap((row) => (Array.isArray(row) ? row : []))
    : null;
  const cost = named(inShapeFlat ?? recipe.ingredients ?? recipe.delta.filter((d) => (d.count ?? 0) < 0));
  const outputId = recipe.result.id ?? registry.itemsByName[item]?.id;
  const outShapeFlat = recipe.outShape
    ? recipe.outShape.flatMap((row) => (Array.isArray(row) ? row : []))
    : null;
  const remaining = outShapeFlat
    ? named(outShapeFlat)
    : named(
        recipe.delta
          .filter((d) => (d.count ?? 0) > 0)
          .map((d) => ({ ...d, count: (d.count ?? 0) - (d.id === outputId ? recipe.result.count : 0) }))
          .filter((d) => (d.count ?? 0) > 0),
      );
  return {
    cost,
    item: { name: item, ...(recipe.result.metadata ? { metadata: recipe.result.metadata } : {}) },
    yield: recipe.result.count,
    count,
    returns: returns ?? remaining,
  };
}

export function dispatchInput<T>(ctx: DispatchContextLike, send: () => T): T {
  ctx.guard();
  if (ctx && typeof ctx === 'object') {
    ctx._dispatched = true;
    ctx._onDispatched?.();
  }
  const result = send();
  if (result !== false) {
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

export function preserveOrAnnotateAbort(
  signal: AbortSignal,
  op: AbortOpLike | null | undefined,
  err: unknown,
): ContractError {
  const errDetails = err && typeof err === 'object' && 'details' in err
    ? (err as { details?: unknown }).details
    : undefined;
  const errDetailsObj = errDetails && typeof errDetails === 'object'
    ? (errDetails as Record<string, unknown>)
    : null;
  if (err instanceof ContractError && errDetailsObj?.dispatch) return err;
  const base = abortReason(signal);
  const existingDispatch = errDetailsObj?.dispatch;
  const hasWritten = op?._trackMutationOnly ? Boolean(op._mutated) : Boolean(op?._mutated || op?._dispatched);
  const dispatch = existingDispatch ?? (hasWritten ? 'sent' : 'notSent');
  const effects = dispatch === 'notSent' ? FX.CONFIRMED : FX.UNKNOWN;
  const baseDetailsObj = base.details && typeof base.details === 'object'
    ? (base.details as Record<string, unknown>)
    : {};
  return new ContractError(base.code, base.message, {
    hint: base.hint,
    details: {
      ...(errDetailsObj ?? {}),
      ...baseDetailsObj,
      dispatch,
      effects,
    },
  });
}
