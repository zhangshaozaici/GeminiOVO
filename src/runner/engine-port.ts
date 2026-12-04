import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { TacticalFrame } from '../contracts/index.js';
import { assertNoModuleImports } from './playbook-loader.js';

const DEFAULT_MAX_JOBS_PER_WORKER = 24;
const MAX_WORKER_PRELOAD_HASHES = 12;

export interface EngineReadyFrame {
  type: 'ready';
}

export interface EngineStartFrame {
  type: 'start';
  code: string;
  preloadCode?: string;
  preloadHash?: string;
  preloadTrusted?: boolean;
  ids: string[];
  writeIds?: string[];
  stdoutLimit: number;
  returnedLimit?: number;
  returnedMaxChars?: number;
  maxCalls?: number;
  maxWriteCalls?: number;
  maxReadCalls?: number;
  wallMs?: number;
  tactical?: TacticalFrame | null;
}

export interface EngineCallFrame {
  type: 'call';
  n: number;
  id: string;
  args?: any;
  oversize?: boolean;
}

export interface EngineReplyFrame {
  type: 'reply';
  n: number;
  value?: any;
  error?: any;
  tactical?: TacticalFrame | null;
}

export interface EngineStdoutFrame {
  type: 'stdout';
  text: string;
}

export interface EngineDoneFrame {
  type: 'done';
  ok: boolean;
  text: string;
  length: number;
  logChars: number;
  omittedLines: number;
  failedCall?: number;
  abbreviated?: boolean;
  isJson?: boolean;
  stack?: string;
}

export interface EngineQuiescedFrame {
  type: 'quiesced';
  ok: boolean;
  pendingRpc: number;
  tainted: boolean;
  rssBytes: number;
}

export type EngineHostToWorkerFrame = EngineStartFrame | EngineReplyFrame;
export type EngineWorkerToHostFrame =
  | EngineReadyFrame
  | EngineCallFrame
  | EngineStdoutFrame
  | EngineDoneFrame
  | EngineQuiescedFrame;
export type EngineFrame = EngineHostToWorkerFrame | EngineWorkerToHostFrame;

export interface EngineExitInfo {
  code: number | null;
  signal: NodeJS.Signals | string | null;
  error?: string;
  reused?: boolean;
}

export interface EngineHandle {
  readonly pid?: number;
  readonly prewarmOutcome?: string;
  readonly workerReused?: boolean;
  readonly forkToReadyMs?: number | null;
  readonly readyPromise?: Promise<number | null>;
  exited: Promise<EngineExitInfo>;
  send(frame: EngineFrame | Record<string, any>): void;
  kill(): void;
  release?(): void;
}

interface ChildSlot {
  pid: number | undefined;
  exited: Promise<EngineExitInfo>;
  readyPromise: Promise<number | null>;
  forkToReadyMs: number | null;
  killed: boolean;
  reused: boolean;
  jobsUsed: number;
  sentPreloadHashes: Set<string>;
  receive?: ((frame: any) => void) | null;
  isAlive(): boolean;
  send(frame: any, onSent?: (err: Error | null) => void): boolean;
  setIdle(idle: boolean): void;
  kill(): void;
}

export class JsEnginePort {
  // One engine per job. Only JSON messages cross the boundary. A replacement QuickJS/WASM
  // adapter implements start(receive) -> { send(frame), kill(), release?(), exited: Promise }.
  start(receive: (frame: any) => void): EngineHandle { throw new Error('JsEnginePort.start must be implemented'); }
  close?(): Promise<void> | void;
}

export class ChildProcessEngine extends JsEnginePort {
  prewarm: boolean;
  maxJobsPerWorker: number;
  closed: boolean;
  children: Set<ChildSlot>;
  pendingReplenishes: Set<NodeJS.Immediate>;
  spare: ChildSlot | null;
  failedSpare: boolean;

  constructor({ prewarm = false, maxJobsPerWorker = DEFAULT_MAX_JOBS_PER_WORKER }: { prewarm?: boolean; maxJobsPerWorker?: number } = {}) {
    super();
    this.prewarm = prewarm;
    this.maxJobsPerWorker = Number.isSafeInteger(maxJobsPerWorker) && maxJobsPerWorker >= 1
      ? maxJobsPerWorker
      : DEFAULT_MAX_JOBS_PER_WORKER;
    this.closed = false;
    this.children = new Set();
    this.pendingReplenishes = new Set();
    this.failedSpare = false;
    this.spare = prewarm ? this.fresh() : null;
  }
  fresh(): ChildSlot {
    const started = performance.now(), ready = Promise.withResolvers<number | null>();
    const child = fork(fileURLToPath(new URL('./worker-entry.js', import.meta.url)), [], {
      execArgv: ['--permission', '--experimental-shadow-realm', '--max-old-space-size=128', '--stack-size=512'],
      env: {}, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'json',
    });
    let closed = false;
    const exited = new Promise<EngineExitInfo>(resolve => {
      let error: string | undefined;
      child.stderr!.setEncoding('utf8');
      child.stderr!.on('data', chunk => { error = ((error ?? '') + chunk).slice(-1024); });
      child.on('error', err => { error = err.message; });
      child.once('close', (code, signal) => {
        closed = true;
        resolve({ code, signal, error });
      });
    });
    const handle: ChildSlot = {
      pid: child.pid,
      exited,
      readyPromise: ready.promise,
      forkToReadyMs: null,
      killed: false,
      reused: false,
      jobsUsed: 0,
      sentPreloadHashes: new Set(),
      receive: null,
      isAlive: () => !closed && !handle.killed && child.exitCode === null && child.signalCode === null && child.connected,
      send(frame, onSent) {
        if (!child.connected) {
          onSent?.(new Error('IPC channel closed.'));
          return false;
        }
        return child.send(frame, err => {
          if (err) child.kill('SIGKILL');
          onSent?.(err ?? null);
        });
      },
      setIdle(idle) {
        if (idle) {
          child.unref?.();
          (child as any).channel?.unref?.();
          (child.stderr as any)?.unref?.();
        } else {
          child.ref?.();
          (child as any).channel?.ref?.();
          (child.stderr as any)?.ref?.();
        }
      },
      kill() {
        handle.killed = true;
        child.kill('SIGKILL');
      },
    };
    this.children.add(handle);
    child.on('message', (frame: any) => {
      if (frame.type === 'ready') {
        handle.forkToReadyMs = performance.now() - started;
        ready.resolve(handle.forkToReadyMs);
        if (this.spare === handle) handle.setIdle(true);
      }
      handle.receive?.(frame);
    });
    exited.then(() => {
      this.children.delete(handle);
      ready.resolve(null); // Startup failure: never dispatch a script to this slot.
      if (this.spare === handle) { this.spare = null; this.failedSpare = true; }
    });
    return handle;
  }
  scheduleReplenish() {
    if (!this.prewarm || this.closed || this.spare) return null;
    try {
      this.spare = this.fresh();
      if (this.spare.forkToReadyMs !== null) this.spare.setIdle(true);
      return this.spare;
    } catch {
      this.spare = null;
      this.failedSpare = true;
      return null;
    }
  }
  start(receive: any) {
    if (this.closed) throw new Error('Runner engine closed.');
    const engine = this;
    const candidate = this.spare;
    this.spare = null;
    const claimed = candidate?.isAlive() ? candidate : null;
    let prewarmOutcome = claimed ? (claimed.forkToReadyMs === null ? 'claimed_not_ready' : 'ready_hit') :
      (candidate || this.failedSpare ? 'fallback' : 'cold');
    this.failedSpare = false;
    let current = claimed ?? this.fresh();
    current.setIdle(false);
    let usedSpare = Boolean(claimed);
    let isReused = Boolean(claimed?.reused);
    let dispatched = false;
    let dispatchFailed = false;
    let receivedAfterReady = false;
    let fallbackUsed = false;
    let killed = false;
    let released = false;
    let replenished = false;
    let pendingStartCallbacks = 0;
    let startFrame = null;
    const pendingFrames: any[] = [];
    const jobDone = Promise.withResolvers<EngineExitInfo>();

    const triggerReplenish = () => {
      if (replenished) return;
      replenished = true;
      try {
        engine.scheduleReplenish();
      } catch {
        engine.failedSpare = true;
      }
    };

    if (!this.closed && this.prewarm && current.jobsUsed + 1 >= this.maxJobsPerWorker) {
      const timer = setImmediate(() => {
        try {
          engine.pendingReplenishes.delete(timer);
          if (!killed && !released && !engine.closed) triggerReplenish();
        } catch {
          engine.failedSpare = true;
        }
      });
      timer.unref?.();
      this.pendingReplenishes.add(timer);
    }

    const dispatchFrame = (slot: ChildSlot, frame: any) => {
      const isStart = frame?.type === 'start';
      let wireFrame = frame;
      let addedHash: string | null = null;
      if (isStart) {
        dispatched = true;
        startFrame = frame;
        pendingStartCallbacks++;
        const hash = typeof frame.preloadHash === 'string' && frame.preloadHash.length > 0 ? frame.preloadHash : null;
        if (hash) {
          if (slot.sentPreloadHashes.has(hash)) {
            slot.sentPreloadHashes.delete(hash);
            slot.sentPreloadHashes.add(hash);
            const { preloadCode: _omit, ...rest } = frame;
            wireFrame = rest;
          } else if (typeof frame.preloadCode === 'string' && frame.preloadCode.length > 0) {
            if (slot.sentPreloadHashes.size >= MAX_WORKER_PRELOAD_HASHES) {
              const oldest = slot.sentPreloadHashes.values().next().value;
              if (oldest !== undefined) slot.sentPreloadHashes.delete(oldest);
            }
            slot.sentPreloadHashes.add(hash);
            addedHash = hash;
          }
        }
      }
      slot.send(wireFrame, (err: any) => {
        if (!isStart) return;
        pendingStartCallbacks = Math.max(0, pendingStartCallbacks - 1);
        if (err && addedHash) slot.sentPreloadHashes.delete(addedHash);
        if (slot !== current) return;
        if (err) dispatchFailed = true;
        else startFrame = null;
      });
    };

    const attach = (slot: any) => {
      slot.receive = (frame: any) => {
        if (frame.type !== 'ready') receivedAfterReady = true;
        receive?.(frame);
      };
    };

    const flushPending = (slot: any) => {
      while (pendingFrames.length) dispatchFrame(slot, pendingFrames.shift());
    };

    attach(current);

    const exited = (async () => {
      while (true) {
        const outcome = await Promise.race([
          current.exited.then(exit => ({ kind: 'exit', exit })),
          jobDone.promise.then(exit => ({ kind: 'release', exit })),
        ]);
        if (outcome.kind === 'release') return outcome.exit;
        const exit = outcome.exit;
        if (pendingStartCallbacks > 0 && !receivedAfterReady && !killed && !released && !engine.closed) {
          await new Promise(resolve => setImmediate(resolve));
        }
        const canFallback = usedSpare && !fallbackUsed && !killed && !released && !engine.closed &&
          !receivedAfterReady && (!dispatched || dispatchFailed);
        if (canFallback) {
          prewarmOutcome = 'fallback';
          fallbackUsed = true;
          usedSpare = false;
          isReused = false;
          dispatched = false;
          dispatchFailed = false;
          if (startFrame && pendingFrames[0] !== startFrame) pendingFrames.unshift(startFrame);
          startFrame = null;
          try {
            current = engine.fresh();
            attach(current);
            flushPending(current);
          } catch (err: any) {
            triggerReplenish();
            return { code: null, signal: null, error: err?.message ?? String(err) };
          }
          continue;
        }
        triggerReplenish();
        return exit;
      }
    })();

    return {
      get pid() { return current.pid; },
      get prewarmOutcome() { return prewarmOutcome; },
      get workerReused() { return isReused; },
      get forkToReadyMs() { return isReused ? 0 : current.forkToReadyMs; },
      get readyPromise() { return current.readyPromise; },
      exited,
      send(frame: any) {
        if (killed || released || engine.closed) return;
        if (frame?.type === 'start') {
          try {
            if (typeof frame.preloadCode === 'string' && frame.preloadCode.length > 0 && frame.preloadTrusted !== true) {
              assertNoModuleImports(frame.preloadCode, { isAsyncRoot: false });
            }
            if (typeof frame.code === 'string') {
              assertNoModuleImports(frame.code, { isAsyncRoot: true });
            }
          } catch (err: any) {
            const text = String(err?.message ?? err);
            queueMicrotask(() => {
              if (!killed && !released) {
                receive?.({ type: 'done', ok: false, text, length: text.length, logChars: 0, omittedLines: 0 });
              }
            });
            return;
          }
        }
        if (usedSpare && !dispatched && current.forkToReadyMs === null) {
          pendingFrames.push(frame);
          if (pendingFrames.length === 1) {
            const slot = current;
            slot.readyPromise.then(ms => {
              if (ms !== null && slot === current && !killed && !released && !engine.closed && slot.isAlive()) {
                flushPending(slot);
              }
            });
          }
          return;
        }
        if (!current.isAlive()) {
          pendingFrames.push(frame);
          return;
        }
        dispatchFrame(current, frame);
      },
      release() {
        if (killed || released) return;
        released = true;
        current.receive = null;
        current.jobsUsed += 1;
        const canPool = !engine.closed && current.jobsUsed < engine.maxJobsPerWorker && current.isAlive() && !engine.spare;
        if (canPool) {
          current.reused = true;
          engine.spare = current;
          current.setIdle(true);
          jobDone.resolve({ code: 0, signal: null, reused: true });
          return;
        }
        current.kill();
        triggerReplenish();
        jobDone.resolve({ code: 0, signal: 'SIGKILL', reused: false });
      },
      kill() {
        if (killed || released) return;
        killed = true;
        current.receive = null;
        current.kill();
        triggerReplenish();
      },
    };
  }
  async close() {
    this.closed = true;
    for (const timer of this.pendingReplenishes) clearImmediate(timer);
    this.pendingReplenishes.clear();
    const targets = new Set(this.children);
    if (this.spare) targets.add(this.spare);
    this.spare = null;
    for (const handle of targets) {
      handle.setIdle(false);
      handle.kill();
    }
    await Promise.allSettled([...targets].map(handle => handle.exited));
  }
}
