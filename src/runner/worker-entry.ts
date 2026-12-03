// Deliberately no project imports: the permission-limited child may read only its own entry.
// Node 24's native ShadowRealm transfers primitives or wrapped callables, never host objects.
// Protocol construction lives outside user code's lexical scope.
declare class ShadowRealm {
  evaluate(sourceText: string): any;
}
interface WorkerJob {
  deliver: ((json: string) => void) | null;
  wallMs: number | null;
  currentTactical?: any;
  tacticalJSON?: string;
}
let currentJob: WorkerJob | null = null;
let workerTainted = false;
const pendingCalls = new Set();
const send = (frame: any) => { if (process.connected) process.send!(frame); };
const MAX_FRAME = 65536;
const DEFAULT_RETURNED_MAX_CHARS = 32_768;

function taintWorker() {
  workerTainted = true;
  if (!currentJob) process.exit(1);
}
process.on('unhandledRejection', taintWorker);
process.on('uncaughtException', taintWorker);

function updateTactical(job: any, frame: any) {
  if (frame === undefined) return;
  const prev = job.currentTactical;
  if (frame && prev && frame.epoch === prev.epoch && frame.dimension === prev.dimension && frame.rev < prev.rev) return;
  job.currentTactical = Object.freeze(frame);
  job.tacticalJSON = JSON.stringify(job.currentTactical);
}

const bootstrap = (rpc: any, output: any, finish: any, specJSON: any, source: any, preloadCode: any, readTactical: any) => {
  'use strict';
  const spec = JSON.parse(specJSON);
  for (const name of Object.getOwnPropertyNames(globalThis)) {
    if (!spec.globals.includes(name)) Reflect.deleteProperty(globalThis,name);
  }
  const SyncFunction = Object.getPrototypeOf(function(){}).constructor;
  const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
  // Import/require gating runs via Acorn AST in the host process before IPC dispatch.
  const encode = JSON.stringify.bind(JSON), decode = JSON.parse.bind(JSON);
  const freeze = Object.freeze.bind(Object), values = Object.values.bind(Object);
  let tacticalJSON = 'null', currentTactical: any = null;
  function freezeFrame(value: any) {
    if (value && typeof value === 'object') {
      const entries = values(value);
      for (let i = 0; i < entries.length; i++) freezeFrame(entries[i]);
      freeze(value);
    }
    return value;
  }
  const pending = new Map();
  const rejected = new WeakMap();
  let seq = 0;
  const mc = Object.create(null);
  function invoke(id: any, args: any) {
    return new Promise((resolve,reject) => {
      const n = ++seq;
      pending.set(n, { resolve,reject });
      try { rpc(n,id,encode(args) ?? 'null'); } catch (err) { pending.delete(n); reject(err); }
    });
  }
  for (const id of spec.ids) {
    const [,group,method] = id.split('.');
    const container = method ? (mc[group] ??= Object.create(null)) : mc;
    const key = method ?? group;
    if (typeof container !== 'object' || Object.hasOwn(container,key)) throw new Error('Capability path collision: '+id);
    container[key] = Object.freeze((args: any) => invoke(id,args));
  }
  for (const value of Object.values(mc)) Object.freeze(value);
  const formatLogArg = (a: any) => {
    if (typeof a === 'string') return a;
    try {
      const encoded = encode(a);
      return encoded === undefined ? String(a) : encoded;
    } catch {
      try { return String(a); } catch { return '[unserializable]'; }
    }
  };
  Object.defineProperties(globalThis,{
    mc:{ value:Object.freeze(mc) },
    console:{ value:Object.freeze({ log:(...args: any[]) => output(args.map(formatLogArg).join(' ')) }) },
    __GET_TACTICAL:{ value:() => {
      const json = readTactical();
      if (json !== tacticalJSON) {
        currentTactical = freezeFrame(decode(json));
        tacticalJSON = json;
      }
      return currentTactical;
    } },
  });
  for (const sample of [function(){}, async function(){}, function*(){}, async function*(){}]) {
    Object.defineProperty(Object.getPrototypeOf(sample),'constructor',{ value:undefined,configurable:false,writable:false });
  }
  if (typeof preloadCode === 'string' && preloadCode.length > 0) {
    const preloadFn = new SyncFunction('"use strict";\n' + preloadCode);
    preloadFn();
    if (Object.hasOwn(globalThis, 'lib')) {
      Object.defineProperty(globalThis, 'lib', {
        value: Object.freeze((globalThis as any).lib),
        enumerable: true,
        configurable: false,
        writable: false,
      });
    }
  }
  const body = '"use strict";\n' + source;
  const program = new AsyncFunction(body);
  const settle = (json: any) => {
    const { n, value, error } = decode(json), call = pending.get(n);
    if (!call) return;
    pending.delete(n);
    if (error) {
      const err = Object.assign(new Error(error.message),error);
      rejected.set(err,n); call.reject(err);
    } else call.resolve(value);
  };
  const fail = (e: any) => finish(false, String(e?.message ?? e),rejected.get(e));
  // Work from the JSON representation: user getters/toJSON run only during the
  // original serialization. Each child gets a byte-independent character budget.
  function shorten(value: any, limit: any) {
    const full=encode(value);
    if (full.length<=limit) return value;
    if (typeof value==='string') {
      let keep=Math.min(value.length-1,limit);
      while (keep>=0) {
        const head=Math.ceil(keep/2), tail=keep-head;
        const s=value.slice(0,head)+'... (+'+(value.length-keep)+' chars omitted)'+(tail?value.slice(-tail):'');
        if (encode(s).length<=limit) return s;
        if (!keep) break;
        keep=Math.floor(keep*.75);
      }
      return '...';
    }
    if (!value || typeof value!=='object') return null;
    const array=Array.isArray(value), keys=Object.keys(value), n=keys.length;
    let triedFull=false;
    for (let edge=3;edge>=0;edge--) {
      const headCount=Math.min(edge,n);
      const tailStart=edge>0 ? Math.max(headCount,n-edge) : n;
      const head=keys.slice(0,headCount), tail=keys.slice(tailStart);
      const omitted=Math.max(0,n-head.length-tail.length);
      if (omitted===0) {
        if (triedFull) continue;
        triedFull=true;
      }
      const out=array?[]:Object.create(null);
      for (const k of head) { if (array) out.push(null); else out[k]=null; }
      if (omitted>0) {
        if (array) out.push('... (+'+omitted+' items omitted)');
        else out.__omitted__='+'+omitted+' keys omitted';
      }
      for (const k of tail) { if (array) out.push(null); else out[k]=null; }
      const selected=[...head,...tail], budget=Math.floor((limit-encode(out).length)/Math.max(1,selected.length))+4;
      if ((selected.length && budget<5) || encode(out).length>limit) continue;
      for (let i=0;i<selected.length;i++) {
        const k=selected[i], index=i+(omitted>0 && i>=head.length ? 1 : 0);
        out[array?index:k]=shorten(value[k],budget);
      }
      if (encode(out).length<=limit) return out;
    }
    const compact=array ? ['+'+n+' items'] : { __omitted__:'+'+n+' keys' };
    if (encode(compact).length<=limit) return compact;
    return array ? [n] : { __omitted__:n };
  }
  function complete(value: any) {
    const full=encode(value ?? null) ?? 'null', limit=spec.returnedLimit;
    if (full.length<=limit) return finish(true,full);
    const json=decode(full);
    let text=encode(shorten(json,limit));
    if (text.length>limit) {
      const fallback=typeof json==='string'
        ? '...'
        : Array.isArray(json)
          ? ['... (+'+json.length+' items omitted)']
          : { __omitted__:'+'+Object.keys(json).length+' keys omitted' };
      text=encode(fallback);
      if (text.length>limit) {
        text=encode(typeof json==='string'?'':Array.isArray(json)?[json.length]:{ __omitted__:Object.keys(json).length });
      }
    }
    return finish(true,text,undefined,full.length,true);
  }
  Promise.resolve().then(program).then(complete,fail).catch(fail);
  return settle;
};

process.on('message', (frame: any) => {
  if (frame.type === 'reply') {
    const { n, value, error, tactical } = frame;
    pendingCalls.delete(n);
    const deliver = currentJob?.deliver;
    if (typeof deliver === 'function') {
      updateTactical(currentJob, tactical);
      deliver(JSON.stringify({ n, value, error }));
    }
    return;
  }
  if (frame.type !== 'start' || currentJob) return;
  if (workerTainted || pendingCalls.size > 0) process.exit(1);
  const { code, preloadCode, preloadTrusted, ids, writeIds, stdoutLimit, returnedLimit, returnedMaxChars, maxCalls, maxWriteCalls, maxReadCalls, wallMs } = frame;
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
  let realm: ShadowRealm | null = new ShadowRealm();
  const job: WorkerJob = { deliver: null, wallMs: Number.isFinite(wallMs) ? wallMs : null };
  updateTactical(job, frame.tactical ?? null);
  currentJob = job;
  // Realm-local ECMAScript TypedArrays only; SharedArrayBuffer and Atomics remain excluded.
  const globals = ('globalThis Infinity NaN undefined Object Array Number Boolean String Symbol BigInt Date Promise ' +
    'RegExp Error AggregateError EvalError RangeError ReferenceError SyntaxError TypeError URIError JSON Math Intl ' +
    'Map Set WeakMap WeakSet Proxy Reflect Iterator ' +
    'ArrayBuffer DataView Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array ' +
    'Float32Array Float64Array BigInt64Array BigUint64Array ' +
    'parseFloat parseInt isFinite isNaN encodeURI encodeURIComponent decodeURI decodeURIComponent').split(' ');
  function rpc(n: any, id: any, json: any) {
    if (done || currentJob !== job) throw new Error('Job already finished.');
    if (hasSplitBudget) {
      if (writeSet.has(id)) {
        if (Number.isSafeInteger(maxWriteCalls) && ++writeCalls > maxWriteCalls + 1) {
          throw new Error('API write call limit exceeded.');
        }
      } else if (Number.isSafeInteger(maxReadCalls) && ++readCalls > maxReadCalls + 1) {
        throw new Error('API read call limit exceeded.');
      }
    } else if (++calls > maxCalls + 1) {
      throw new Error('API call limit exceeded.');
    }
    pendingCalls.add(n);
    if (json.length > MAX_FRAME) { send({ type: 'call', n, id, oversize: true }); return; }
    send({ type: 'call', n, id, args: JSON.parse(json) });
  }
  function log(line: any) {
    if (done || currentJob !== job) return;
    const text = (logLines++ ? '\n' : '') + line;
    if (sent >= stdoutLimit) omittedLines++;
    logChars += text.length;
    const chunk = text.slice(0, stdoutLimit - sent);
    sent += chunk.length;
    if (chunk.length) send({ type: 'stdout', text: chunk });
  }
  function finish(ok: boolean, text: string, failedCall?: number, length = text.length, isJson?: boolean) {
    if (done) return;
    done = true;
    const bounded = isJson ? text : text.slice(0, effectiveReturnedLimit);
    job.deliver = null;
    realm = null;
    send({ type: 'done', ok, text: bounded, length, logChars, omittedLines, failedCall,
      ...(isJson !== undefined && { abbreviated: true, isJson }) });
    if (!ok) {
      currentJob = null;
      return;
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
    };
    // Keep the job active until the rejection checkpoint unless already tainted.
    if (workerTainted) quiesce();
    else setImmediate(quiesce);
  }
  try {
    job.deliver = realm.evaluate('(' + bootstrap.toString() + ')')(
      rpc, log, finish,
      JSON.stringify({ globals, ids, returnedLimit: effectiveReturnedLimit, preloadTrusted: preloadTrusted === true }),
      code, preloadCode ?? '', () => job.tacticalJSON
    );
  } catch (err: any) { finish(false, err.message); }
});
process.on('disconnect', () => process.exit(0));
send({ type:'ready' });
