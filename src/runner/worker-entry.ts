// Deliberately no project imports: the permission-limited child may read only its own entry.
// Node 24's native ShadowRealm transfers primitives or wrapped callables, never host objects.
// Protocol construction lives outside user code's lexical scope.
declare class ShadowRealm {
  evaluate(sourceText: string): unknown;
}
interface TacticalLike {
  epoch: number;
  dimension: string;
  rev: number;
  [key: string]: unknown;
}
interface WorkerJob {
  deliver: ((json: string) => void) | null;
  wallMs: number | null;
  currentTactical?: TacticalLike | null;
  tacticalJSON?: string;
}
interface RealmHandlers {
  rpc: (n: number, id: string, json: string) => void;
  output: (line: string) => void;
  finish: (ok: boolean, text: string, failedCall?: number, length?: number, isJson?: boolean, stack?: string) => void;
  readTactical: () => string;
}
interface StandbyRealmEntry {
  key: string;
  realm: ShadowRealm;
  dispatch: (op: string, arg: string) => void;
  handlers: RealmHandlers;
}
interface PrewarmSpec {
  key: string;
  preloadCode: string;
  ids: string[];
  returnedLimit: number;
  globals: string[];
}
interface WorkerInboundReply {
  type: 'reply';
  n: number;
  resJson?: string;
  value?: unknown;
  error?: unknown;
  tactical?: TacticalLike | null;
}
interface WorkerInboundStart {
  type: 'start';
  code: string;
  preloadCode?: string;
  preloadHash?: string;
  ids?: string[];
  writeIds?: string[];
  stdoutLimit: number;
  returnedLimit?: number;
  returnedMaxChars?: number;
  maxCalls: number;
  maxWriteCalls?: number;
  maxReadCalls?: number;
  wallMs?: number;
  tactical?: TacticalLike | null;
}
type WorkerInboundFrame = WorkerInboundReply | WorkerInboundStart;
type BootstrapFn = (
  rpc: (n: number, id: string, json: string) => void,
  output: (line: string) => void,
  finish: (ok: boolean, text: string, failedCall?: number, length?: number, isJson?: boolean, stack?: string) => void,
  specJSON: string,
  preloadCode: string,
  readTactical: () => string,
) => (op: string, arg: string) => void;

const MAX_PRELOAD_CACHE = 6;
const MAX_STANDBY_RSS_BYTES = 144 * 1024 * 1024;
const MAX_STACK_CHARS = 1500;
const REALM_GLOBALS = (
  'globalThis Infinity NaN undefined Object Array Number Boolean String Symbol BigInt Date Promise ' +
  'RegExp Error AggregateError EvalError RangeError ReferenceError SyntaxError TypeError URIError JSON Math Intl ' +
  'Map Set WeakMap WeakSet Proxy Reflect Iterator ' +
  'ArrayBuffer DataView Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array ' +
  'Float32Array Float64Array BigInt64Array BigUint64Array ' +
  'parseFloat parseInt isFinite isNaN encodeURI encodeURIComponent decodeURI decodeURIComponent'
).split(' ');

let currentJob: WorkerJob | null = null;
let workerTainted = false;
let standbyRealm: StandbyRealmEntry | null = null;
let standbyTimer: ReturnType<typeof setImmediate> | null = null;
let lastPrewarmSpec: PrewarmSpec | null = null;
const pendingCalls = new Set<number>();
const preloadCache = new Map<string, string>();
const send = (frame: Record<string, unknown>) => { if (process.connected) process.send!(frame); };
const MAX_FRAME = 65536;
const DEFAULT_RETURNED_MAX_CHARS = 32_768;

function getCachedPreload(hash: string): string | undefined {
  if (!preloadCache.has(hash)) return undefined;
  const val = preloadCache.get(hash)!;
  preloadCache.delete(hash);
  preloadCache.set(hash, val);
  return val;
}

function setCachedPreload(hash: string, code: string): void {
  if (preloadCache.has(hash)) preloadCache.delete(hash);
  else if (preloadCache.size >= MAX_PRELOAD_CACHE) {
    const oldest = preloadCache.keys().next().value;
    if (oldest !== undefined) preloadCache.delete(oldest);
  }
  preloadCache.set(hash, code);
}

function scrubStack(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  const cleaned = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b[0-9a-f]{64}\b/gi, '[REDACTED_SECRET]');
  return cleaned.length > MAX_STACK_CHARS ? cleaned.slice(0, MAX_STACK_CHARS) : cleaned;
}

function clearStandbyTimer() {
  if (standbyTimer) {
    clearImmediate(standbyTimer);
    standbyTimer = null;
  }
}

function taintWorker() {
  workerTainted = true;
  clearStandbyTimer();
  standbyRealm = null;
  if (!currentJob) process.exit(1);
}
process.on('unhandledRejection', taintWorker);
process.on('uncaughtException', taintWorker);

function updateTactical(job: WorkerJob, frame: TacticalLike | null | undefined): void {
  if (frame === undefined) return;
  const prev = job.currentTactical;
  if (frame && prev && frame.epoch === prev.epoch && frame.dimension === prev.dimension && frame.rev <= prev.rev) return;
  job.currentTactical = frame ? Object.freeze(frame) : null;
  job.tacticalJSON = JSON.stringify(job.currentTactical);
}

const bootstrap = (
  rpc: (n: number, id: string, json: string) => void,
  output: (line: string) => void,
  finish: (ok: boolean, text: string, failedCall?: number, length?: number, isJson?: boolean, stack?: string) => void,
  specJSON: string,
  preloadCode: string,
  readTactical: () => string,
) => {
  'use strict';
  const spec = JSON.parse(specJSON) as { globals: string[]; ids: string[]; returnedLimit: number };
  for (const name of Object.getOwnPropertyNames(globalThis)) {
    if (!spec.globals.includes(name)) Reflect.deleteProperty(globalThis, name);
  }
  const SyncFunction = Object.getPrototypeOf(function(){}).constructor as new (...args: string[]) => () => unknown;
  const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor as new (...args: string[]) => () => Promise<unknown>;
  // Import/require gating runs via Acorn AST in the host process before IPC dispatch.
  // Cache primordials before preload or user code can mutate shared prototypes/globals.
  const encode = JSON.stringify.bind(JSON), decode = JSON.parse.bind(JSON);
  const freeze = Object.freeze.bind(Object), values = Object.values.bind(Object);
  const objectKeys = Object.keys, objectAssign = Object.assign, objectCreate = Object.create;
  const fnCallBind = SyncFunction.prototype.bind.bind(SyncFunction.prototype.call) as <F extends (...a: never[]) => unknown>(fn: F) => (thisArg: unknown, ...args: Parameters<F>) => ReturnType<F>;
  const mapGet = fnCallBind(Map.prototype.get) as <K, V>(m: Map<K, V>, k: K) => V | undefined;
  const mapSet = fnCallBind(Map.prototype.set) as <K, V>(m: Map<K, V>, k: K, v: V) => Map<K, V>;
  const mapDelete = fnCallBind(Map.prototype.delete) as <K, V>(m: Map<K, V>, k: K) => boolean;
  const mapHas = fnCallBind(Map.prototype.has) as <K, V>(m: Map<K, V>, k: K) => boolean;
  const mapValues = fnCallBind(Map.prototype.values);
  const weakMapGet = fnCallBind(WeakMap.prototype.get) as <K extends WeakKey, V>(m: WeakMap<K, V>, k: K) => V | undefined;
  const weakMapSet = fnCallBind(WeakMap.prototype.set) as <K extends WeakKey, V>(m: WeakMap<K, V>, k: K, v: V) => WeakMap<K, V>;
  const weakMapHas = fnCallBind(WeakMap.prototype.has) as <K extends WeakKey, V>(m: WeakMap<K, V>, k: K) => boolean;
  const promiseThen = fnCallBind(Promise.prototype.then) as <T>(p: Promise<T>, onFulfilled?: (v: T) => unknown, onRejected?: (e: unknown) => unknown) => Promise<unknown>;
  const promiseResolve = Promise.resolve.bind(Promise);
  const PromiseCtor = Promise;
  const ErrorCtor = Error;
  const StringCtor = String;
  const arrayIsArray = Array.isArray;
  const arrayMap = fnCallBind(Array.prototype.map) as <T, U>(arr: readonly T[], fn: (v: T, i: number, a: T[]) => U) => U[];
  const arrayJoin = fnCallBind(Array.prototype.join) as (arr: readonly unknown[], sep?: string) => string;
  const arraySlice = fnCallBind(Array.prototype.slice) as <T>(arr: readonly T[], start?: number, end?: number) => T[];
  const arrayPush = fnCallBind(Array.prototype.push) as <T>(arr: T[], ...items: T[]) => number;
  const stringSlice = fnCallBind(String.prototype.slice) as (str: string, start?: number, end?: number) => string;
  const mathMin = Math.min, mathMax = Math.max, mathCeil = Math.ceil, mathFloor = Math.floor;
  void mapValues;
  let tacticalJSON = 'null', currentTactical: unknown = null;
  function freezeFrame(value: unknown): unknown {
    if (value && typeof value === 'object') {
      const entries = values(value as Record<string, unknown>);
      for (let i = 0; i < entries.length; i++) freezeFrame(entries[i]);
      freeze(value);
    }
    return value;
  }
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  const rejected = new WeakMap<WeakKey, number>();
  let seq = 0;
  const mc = objectCreate(null) as Record<string, unknown>;
  function invoke(id: string, args: unknown): Promise<unknown> {
    return new PromiseCtor((resolve, reject) => {
      const n = ++seq;
      mapSet(pending, n, { resolve, reject });
      try { rpc(n, id, encode(args) ?? 'null'); } catch (err) { mapDelete(pending, n); reject(err); }
    });
  }
  for (const id of spec.ids) {
    const [, group, method] = id.split('.');
    const container = (method ? (mc[group] ??= objectCreate(null)) : mc) as Record<string, unknown>;
    const key = method ?? group;
    if (typeof container !== 'object' || Object.hasOwn(container, key)) throw new ErrorCtor('Capability path collision: ' + id);
    container[key] = freeze((args: unknown) => invoke(id, args));
  }
  for (const value of values(mc)) freeze(value);
  const formatLogArg = (a: unknown): string => {
    if (typeof a === 'string') return a;
    try {
      const encoded = encode(a);
      return encoded === undefined ? StringCtor(a) : encoded;
    } catch {
      try { return StringCtor(a); } catch { return '[unserializable]'; }
    }
  };
  Object.defineProperties(globalThis, {
    mc: { value: freeze(mc) },
    console: { value: freeze({ log: (...args: unknown[]) => output(arrayJoin(arrayMap(args, formatLogArg), ' ')) }) },
    __GET_TACTICAL: { value: () => {
      const json = readTactical();
      if (json !== tacticalJSON) {
        currentTactical = freezeFrame(decode(json));
        tacticalJSON = json;
      }
      return currentTactical;
    } },
  });
  for (const sample of [function(){}, async function(){}, function*(){}, async function*(){}]) {
    Object.defineProperty(Object.getPrototypeOf(sample), 'constructor', { value: undefined, configurable: false, writable: false });
  }
  if (typeof preloadCode === 'string' && preloadCode.length > 0) {
    const preloadFn = new SyncFunction('"use strict";\n' + preloadCode);
    preloadFn();
    const g = globalThis as Record<string, unknown>;
    if (Object.hasOwn(globalThis, 'lib')) {
      Object.defineProperty(globalThis, 'lib', {
        value: freeze(g.lib),
        enumerable: true,
        configurable: false,
        writable: false,
      });
    }
  }
  const settle = (json: string) => {
    const { n, value, error } = decode(json) as { n: number; value?: unknown; error?: { message?: string } & Record<string, unknown> };
    if (!mapHas(pending, n)) return;
    const call = mapGet(pending, n)!;
    mapDelete(pending, n);
    if (error) {
      const err = objectAssign(new ErrorCtor(error.message), error);
      weakMapSet(rejected, err, n); call.reject(err);
    } else call.resolve(value);
  };
  const fail = (e: unknown) => {
    const errObj = e && (typeof e === 'object' || typeof e === 'function') ? (e as { stack?: unknown; message?: unknown }) : null;
    let stack = '';
    try { stack = typeof errObj?.stack === 'string' ? stringSlice(errObj.stack, 0, 1500) : ''; } catch {}
    const failedCall = errObj !== null && weakMapHas(rejected, errObj)
      ? weakMapGet(rejected, errObj)
      : undefined;
    finish(false, StringCtor(errObj?.message ?? e), failedCall, undefined, undefined, stack);
  };
  // Work from the JSON representation: user getters/toJSON run only during the
  // original serialization. Each child gets a byte-independent character budget.
  function shorten(value: unknown, limit: number): unknown {
    const full = encode(value);
    if (full.length <= limit) return value;
    if (typeof value === 'string') {
      let keep = mathMin(value.length - 1, limit);
      while (keep >= 0) {
        const head = mathCeil(keep / 2), tail = keep - head;
        const s = stringSlice(value, 0, head) + '... (+' + (value.length - keep) + ' chars omitted)' + (tail ? stringSlice(value, -tail) : '');
        if (encode(s).length <= limit) return s;
        if (!keep) break;
        keep = mathFloor(keep * .75);
      }
      return '...';
    }
    if (!value || typeof value !== 'object') return null;
    const array = arrayIsArray(value), keys = objectKeys(value), n = keys.length;
    const rec = value as Record<string, unknown>;
    let triedFull = false;
    for (let edge = 3; edge >= 0; edge--) {
      const headCount = mathMin(edge, n);
      const tailStart = edge > 0 ? mathMax(headCount, n - edge) : n;
      const head = arraySlice(keys, 0, headCount), tail = arraySlice(keys, tailStart);
      const omitted = mathMax(0, n - head.length - tail.length);
      if (omitted === 0) {
        if (triedFull) continue;
        triedFull = true;
      }
      const outArr: unknown[] | null = array ? [] : null;
      const outObj: Record<string, unknown> | null = array ? null : (objectCreate(null) as Record<string, unknown>);
      const out: unknown = outArr ?? outObj;
      for (let i = 0; i < head.length; i++) { if (outArr) arrayPush(outArr, null); else outObj![head[i]] = null; }
      if (omitted > 0) {
        if (outArr) arrayPush(outArr, '... (+' + omitted + ' items omitted)');
        else outObj!.__omitted__ = '+' + omitted + ' keys omitted';
      }
      for (let i = 0; i < tail.length; i++) { if (outArr) arrayPush(outArr, null); else outObj![tail[i]] = null; }
      const selected: string[] = [];
      for (let i = 0; i < head.length; i++) arrayPush(selected, head[i]);
      for (let i = 0; i < tail.length; i++) arrayPush(selected, tail[i]);
      const budget = mathFloor((limit - encode(out).length) / mathMax(1, selected.length)) + 4;
      if ((selected.length && budget < 5) || encode(out).length > limit) continue;
      for (let i = 0; i < selected.length; i++) {
        const k = selected[i], index = i + (omitted > 0 && i >= head.length ? 1 : 0);
        if (outArr) outArr[index] = shorten(rec[k], budget);
        else outObj![k] = shorten(rec[k], budget);
      }
      if (encode(out).length <= limit) return out;
    }
    const compact = array ? ['+' + n + ' items'] : { __omitted__: '+' + n + ' keys' };
    if (encode(compact).length <= limit) return compact;
    return array ? [n] : { __omitted__: n };
  }
  function complete(value: unknown) {
    const full = encode(value ?? null) ?? 'null', limit = spec.returnedLimit;
    if (full.length <= limit) return finish(true, full);
    const json: unknown = decode(full);
    let text = encode(shorten(json, limit));
    if (text.length > limit) {
      const fallback = typeof json === 'string'
        ? '...'
        : arrayIsArray(json)
          ? ['... (+' + json.length + ' items omitted)']
          : { __omitted__: '+' + objectKeys(json as Record<string, unknown>).length + ' keys omitted' };
      text = encode(fallback);
      if (text.length > limit) {
        text = encode(typeof json === 'string' ? '' : arrayIsArray(json) ? [json.length] : { __omitted__: objectKeys(json as Record<string, unknown>).length });
      }
    }
    return finish(true, text, undefined, full.length, true);
  }
  return (op: string, arg: string) => {
    if (op === 'settle') { settle(arg); return; }
    if (op === 'run') {
      try {
        const body = '"use strict";\n' + arg + '\n//# sourceURL=user-script.js';
        const program = new AsyncFunction(body);
        const safeComplete = (v: unknown) => {
          try { complete(v); } catch (err) { fail(err); }
        };
        promiseThen(promiseResolve(), () => {
          try {
            const ret = program();
            promiseThen(ret, safeComplete, fail);
          } catch (err) {
            fail(err);
          }
        });
      } catch (err) {
        fail(err);
      }
    }
  };
};

const NOOP_HANDLERS: RealmHandlers = {
  rpc: () => {},
  output: () => {},
  finish: () => {},
  readTactical: () => 'null',
};

function buildFreshRealm(spec: { preloadCode: string; ids: string[]; returnedLimit: number; globals: string[] }, handlers: RealmHandlers) {
  const realm = new ShadowRealm();
  const factory = realm.evaluate('(' + bootstrap.toString() + ')') as BootstrapFn;
  const dispatch = factory(
    (n: number, id: string, json: string) => handlers.rpc(n, id, json),
    (line: string) => handlers.output(line),
    (ok: boolean, text: string, failedCall?: number, length?: number, isJson?: boolean, stack?: string) =>
      handlers.finish(ok, text, failedCall, length, isJson, stack),
    JSON.stringify({ globals: spec.globals, ids: spec.ids, returnedLimit: spec.returnedLimit }),
    spec.preloadCode,
    () => handlers.readTactical(),
  );
  return { realm, dispatch };
}

function scheduleStandbyPrewarm() {
  clearStandbyTimer();
  if (workerTainted || currentJob || pendingCalls.size > 0 || standbyRealm || !lastPrewarmSpec) return;
  const spec = lastPrewarmSpec;
  standbyTimer = setImmediate(() => {
    standbyTimer = null;
    if (workerTainted || currentJob || pendingCalls.size > 0 || standbyRealm) return;
    if (process.memoryUsage().rss > MAX_STANDBY_RSS_BYTES) return;
    try {
      const handlers: RealmHandlers = { ...NOOP_HANDLERS };
      const { realm, dispatch } = buildFreshRealm(spec, handlers);
      standbyRealm = { key: spec.key, realm, dispatch, handlers };
    } catch {
      standbyRealm = null;
    }
  });
  standbyTimer.unref?.();
}

process.on('message', (rawFrame: unknown) => {
  if (!rawFrame || typeof rawFrame !== 'object') return;
  const frame = rawFrame as WorkerInboundFrame;
  if (frame.type === 'reply') {
    const { n, resJson, value, error, tactical } = frame;
    pendingCalls.delete(n);
    const deliver = currentJob?.deliver;
    if (typeof deliver === 'function' && currentJob) {
      updateTactical(currentJob, tactical);
      deliver(typeof resJson === 'string' ? resJson : JSON.stringify({ n, value, error }));
    }
    return;
  }
  if (frame.type !== 'start' || currentJob) return;
  if (workerTainted || pendingCalls.size > 0) process.exit(1);
  clearStandbyTimer();
  const { code, preloadCode, preloadHash, ids, writeIds, stdoutLimit, returnedLimit, returnedMaxChars, maxCalls, maxWriteCalls, maxReadCalls, wallMs } = frame;
  const rawReturnedLimit = returnedLimit ?? returnedMaxChars ?? DEFAULT_RETURNED_MAX_CHARS;
  const effectiveReturnedLimit = Number.isSafeInteger(rawReturnedLimit) && rawReturnedLimit >= 16
    ? rawReturnedLimit
    : DEFAULT_RETURNED_MAX_CHARS;
  const hasSplitBudget = Number.isSafeInteger(maxWriteCalls) || Number.isSafeInteger(maxReadCalls);
  const writeSet = new Set(Array.isArray(writeIds) ? writeIds : [
    'mc.look', 'mc.control', 'mc.move', 'mc.equip', 'mc.use', 'mc.dig', 'mc.attack', 'mc.drop', 'mc.window',
  ]);
  let sent = 0, logChars = 0, logLines = 0, omittedLines = 0, calls = 0, writeCalls = 0, readCalls = 0;
  let done = false;
  const job: WorkerJob = { deliver: null, wallMs: typeof wallMs === 'number' && Number.isFinite(wallMs) ? wallMs : null };
  updateTactical(job, frame.tactical ?? null);
  currentJob = job;

  let resolvedPreload = '';
  let resolvedPreloadHash = typeof preloadHash === 'string' ? preloadHash : '';
  if (typeof preloadCode === 'string' && preloadCode.length > 0) {
    resolvedPreload = preloadCode;
    if (resolvedPreloadHash) setCachedPreload(resolvedPreloadHash, preloadCode);
  } else if (resolvedPreloadHash) {
    const cached = getCachedPreload(resolvedPreloadHash);
    if (cached === undefined) {
      currentJob = null;
      const text = `Missing cached preload for hash "${resolvedPreloadHash}".`;
      send({ type: 'done', ok: false, text, length: text.length, logChars: 0, omittedLines: 0 });
      return;
    }
    resolvedPreload = cached;
  }

  const idsList: string[] = Array.isArray(ids) ? ids : [];
  const idsKey = idsList.join('\0');
  const realmKey = `${resolvedPreloadHash}\0${idsKey}\0${effectiveReturnedLimit}`;

  function rpc(n: number, id: string, json: string) {
    if (done || currentJob !== job) throw new Error('Job already finished.');
    if (hasSplitBudget) {
      if (writeSet.has(id)) {
        if (typeof maxWriteCalls === 'number' && Number.isSafeInteger(maxWriteCalls) && ++writeCalls > maxWriteCalls + 1) {
          throw new Error('API write call limit exceeded.');
        }
      } else if (typeof maxReadCalls === 'number' && Number.isSafeInteger(maxReadCalls) && ++readCalls > maxReadCalls + 1) {
        throw new Error('API read call limit exceeded.');
      }
    } else if (++calls > maxCalls + 1) {
      throw new Error('API call limit exceeded.');
    }
    pendingCalls.add(n);
    if (json.length > MAX_FRAME) { send({ type: 'call', n, id, oversize: true }); return; }
    send({ type: 'call', n, id, argsJson: json });
  }
  function log(line: string) {
    if (done || currentJob !== job) return;
    const text = (logLines++ ? '\n' : '') + line;
    if (sent >= stdoutLimit) omittedLines++;
    logChars += text.length;
    const chunk = text.slice(0, stdoutLimit - sent);
    sent += chunk.length;
    if (chunk.length) send({ type: 'stdout', text: chunk });
  }

  let realmRef: ShadowRealm | null = null;
  let realmHandlers: RealmHandlers | null = null;

  function finish(ok: boolean, text: string, failedCall?: number, length = text.length, isJson?: boolean, stack?: string) {
    if (done) return;
    done = true;
    const bounded = isJson ? text : text.slice(0, effectiveReturnedLimit);
    const cleanedStack = !ok ? scrubStack(stack) : undefined;
    job.deliver = null;
    if (realmHandlers) Object.assign(realmHandlers, NOOP_HANDLERS);
    realmHandlers = null;
    realmRef = null;
    send({
      type: 'done',
      ok,
      text: bounded,
      length,
      logChars,
      omittedLines,
      failedCall,
      ...(isJson !== undefined && { abbreviated: true, isJson }),
      ...(cleanedStack !== undefined && { stack: cleanedStack }),
    });
    if (!workerTainted && pendingCalls.size === 0) {
      lastPrewarmSpec = {
        key: realmKey,
        preloadCode: resolvedPreload,
        ids: idsList,
        returnedLimit: effectiveReturnedLimit,
        globals: REALM_GLOBALS,
      };
    }
    const quiesce = () => {
      const pendingRpc = pendingCalls.size;
      currentJob = null;
      send({
        type: 'quiesced',
        ok: !workerTainted && pendingRpc === 0,
        pendingRpc,
        tainted: workerTainted,
        rssBytes: process.memoryUsage().rss,
      });
      if (!workerTainted && pendingRpc === 0) {
        scheduleStandbyPrewarm();
      }
    };
    // Keep the job active until the rejection checkpoint unless already tainted.
    if (workerTainted) quiesce();
    else setImmediate(quiesce);
  }

  try {
    const jobHandlers: RealmHandlers = {
      rpc,
      output: log,
      finish,
      readTactical: () => job.tacticalJSON ?? 'null',
    };
    let dispatch: (op: string, arg: string) => void;
    if (standbyRealm && standbyRealm.key === realmKey) {
      const ready = standbyRealm;
      standbyRealm = null;
      Object.assign(ready.handlers, jobHandlers);
      realmHandlers = ready.handlers;
      realmRef = ready.realm;
      dispatch = ready.dispatch;
    } else {
      standbyRealm = null;
      realmHandlers = jobHandlers;
      const fresh = buildFreshRealm(
        { preloadCode: resolvedPreload, ids: idsList, returnedLimit: effectiveReturnedLimit, globals: REALM_GLOBALS },
        jobHandlers,
      );
      realmRef = fresh.realm;
      dispatch = fresh.dispatch;
    }
    void realmRef;
    job.deliver = (json: string) => dispatch('settle', json);
    dispatch('run', code);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    finish(false, msg, undefined, undefined, undefined, stack);
  }
});
process.on('disconnect', () => process.exit(0));
send({ type: 'ready' });
