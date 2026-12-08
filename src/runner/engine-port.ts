import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { TacticalFrame } from '../contracts/index.js';
import { assertNoModuleImports } from './playbook-loader.js';

const DEFAULT_MAX_JOBS_PER_WORKER = 24;
const MAX_WORKER_PRELOAD_HASHES = 6;

export interface EngineReadyFrame {
  type: 'ready';
  workerInitMs?: number;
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
  args?: unknown;
  argsJson?: string;
  oversize?: boolean;
}

export interface EngineReplyFrame {
  type: 'reply';
  n: number;
  value?: unknown;
  error?: unknown;
  resJson?: string;
  tactical?: TacticalFrame | null;
}

export interface EngineStdoutFrame {
  type: 'stdout';
  text: string;
}

export interface EngineCheckpointFrame {
  type: 'checkpoint';
  dataJson: string;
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
  | EngineCheckpointFrame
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
  readonly workerInitMs?: number | null;
  readonly readyPromise?: Promise<number | null>;
  exited: Promise<EngineExitInfo>;
  send(frame: EngineFrame | Record<string, unknown>): void;
  kill(reason?: string): void;
  release?(): void;
}

interface UnrefableHandle {
  ref?: () => void;
  unref?: () => void;
}

interface ChildSlot {
  pid: number | undefined;
  exited: Promise<EngineExitInfo>;
  readyPromise: Promise<number | null>;
  forkToReadyMs: number | null;
  workerInitMs: number | null;
  killed: boolean;
  reused: boolean;
  jobsUsed: number;
  sentPreloadHashes: Set<string>;
  receive?: ((frame: EngineWorkerToHostFrame) => void) | null;
  isAlive(): boolean;
  send(frame: EngineFrame | Record<string, unknown>, onSent?: (err: Error | null) => void): boolean;
  setIdle(idle: boolean): void;
  kill(): void;
}

export class JsEnginePort {
  // One engine per job. Only JSON messages cross the boundary. A replacement QuickJS/WASM
  // adapter implements start(receive) -> { send(frame), kill(), release?(), exited: Promise }.
  start(receive: (frame: EngineWorkerToHostFrame) => void): EngineHandle { throw new Error('JsEnginePort.start must be implemented'); }
  close?(): Promise<void> | void;
  onTrace?: ((event: Record<string, unknown>) => void) | null;
}

export class ChildProcessEngine extends JsEnginePort {
  prewarm: boolean;
  maxJobsPerWorker: number;
  closed: boolean;
  children: Set<ChildSlot>;
  pendingReplenishes: Set<NodeJS.Immediate>;
  spare: ChildSlot | null;
  failedSpare: boolean;
  onTrace: ((event: Record<string, unknown>) => void) | null;

  constructor({
    prewarm = false,
    maxJobsPerWorker = DEFAULT_MAX_JOBS_PER_WORKER,
    onTrace = null,
  }: {
    prewarm?: boolean;
    maxJobsPerWorker?: number;
    onTrace?: ((event: Record<string, unknown>) => void) | null;
  } = {}) {
    super();
    this.prewarm = prewarm;
    this.maxJobsPerWorker = Number.isSafeInteger(maxJobsPerWorker) && maxJobsPerWorker >= 1
      ? maxJobsPerWorker
      : DEFAULT_MAX_JOBS_PER_WORKER;
    this.closed = false;
    this.children = new Set();
    this.pendingReplenishes = new Set();
    this.failedSpare = false;
    this.onTrace = typeof onTrace === 'function' ? onTrace : null;
    this.spare = prewarm ? this.fresh() : null;
  }
  private emitTrace(event: Record<string, unknown>, extraTrace?: ((event: Record<string, unknown>) => void) | null): void {
    const primary = typeof this.onTrace === 'function' ? this.onTrace : null;
    const secondary = typeof extraTrace === 'function' && extraTrace !== primary ? extraTrace : null;
    if (primary) {
      try { primary(event); } catch { /* ignore trace sink errors */ }
    }
    if (secondary) {
      try { secondary(event); } catch { /* ignore trace sink errors */ }
    }
  }
  fresh(): ChildSlot {
    const started = performance.now(), ready = Promise.withResolvers<number | null>();
    const child = fork(fileURLToPath(new URL('./worker-entry.js', import.meta.url)), [], {
      execArgv: ['--permission', '--experimental-shadow-realm', '--max-old-space-size=160', '--stack-size=512'],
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
      workerInitMs: null,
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
        const channelHandle = (child as { channel?: UnrefableHandle | null }).channel;
        const stderrHandle = child.stderr as UnrefableHandle | null;
        if (idle) {
          child.unref?.();
          channelHandle?.unref?.();
          stderrHandle?.unref?.();
        } else {
          child.ref?.();
          channelHandle?.ref?.();
          stderrHandle?.ref?.();
        }
      },
      kill() {
        handle.killed = true;
        child.kill('SIGKILL');
      },
    };
    this.children.add(handle);
    child.on('message', (rawFrame: unknown) => {
      if (!rawFrame || typeof rawFrame !== 'object') return;
      const frame = rawFrame as EngineWorkerToHostFrame;
      if (frame.type === 'ready') {
        handle.forkToReadyMs = performance.now() - started;
        handle.workerInitMs = typeof frame.workerInitMs === 'number' && Number.isFinite(frame.workerInitMs) ? frame.workerInitMs : null;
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
  start(receive: (frame: EngineWorkerToHostFrame) => void, opts: { onTrace?: ((event: Record<string, unknown>) => void) | null } = {}): EngineHandle {
    if (this.closed) throw new Error('Runner engine closed.');
    const engine = this;
    const extraTrace = typeof opts?.onTrace === 'function' ? opts.onTrace : null;
    const candidate = this.spare;
    this.spare = null;
    const claimed = candidate?.isAlive() ? candidate : null;
    let prewarmOutcome = claimed ? (claimed.forkToReadyMs === null ? 'claimed_not_ready' : 'ready_hit') :
      (candidate || this.failedSpare ? 'fallback' : 'cold');
    this.failedSpare = false;
    let current = claimed ?? this.fresh();
    if (!claimed) {
      this.emitTrace({
        cat: 'runner',
        event: 'runner.cold_fork',
        level: 'info',
        ok: true,
        reason: prewarmOutcome,
        detail: { pid: current.pid ?? null, prewarmOutcome },
      }, extraTrace);
    }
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
    let startFrame: EngineFrame | Record<string, unknown> | null = null;
    const pendingFrames: Array<EngineFrame | Record<string, unknown>> = [];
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

    const dispatchFrame = (slot: ChildSlot, frame: EngineFrame | Record<string, unknown>) => {
      const rec = frame as Record<string, unknown>;
      const isStart = rec?.type === 'start';
      let wireFrame: EngineFrame | Record<string, unknown> = frame;
      let addedHash: string | null = null;
      if (isStart) {
        dispatched = true;
        startFrame = frame;
        pendingStartCallbacks++;
        const hash = typeof rec.preloadHash === 'string' && rec.preloadHash.length > 0 ? rec.preloadHash : null;
        if (hash) {
          if (slot.sentPreloadHashes.has(hash)) {
            slot.sentPreloadHashes.delete(hash);
            slot.sentPreloadHashes.add(hash);
            const { preloadCode: _omit, ...rest } = rec;
            wireFrame = rest;
          } else if (typeof rec.preloadCode === 'string' && rec.preloadCode.length > 0) {
            if (slot.sentPreloadHashes.size >= MAX_WORKER_PRELOAD_HASHES) {
              const oldest = slot.sentPreloadHashes.values().next().value;
              if (oldest !== undefined) slot.sentPreloadHashes.delete(oldest);
            }
            slot.sentPreloadHashes.add(hash);
            addedHash = hash;
          }
        }
      } else if (rec?.type === 'reply' && typeof rec.resJson !== 'string') {
        try {
          const { n, value, error, tactical } = rec;
          wireFrame = {
            type: 'reply',
            n,
            resJson: JSON.stringify({ n, value, error }),
            ...(tactical !== undefined ? { tactical } : {}),
          };
        } catch {
          wireFrame = frame;
        }
      }
      slot.send(wireFrame, (err: Error | null) => {
        if (!isStart) return;
        pendingStartCallbacks = Math.max(0, pendingStartCallbacks - 1);
        if (err && addedHash) slot.sentPreloadHashes.delete(addedHash);
        if (slot !== current) return;
        if (err) dispatchFailed = true;
        else startFrame = null;
      });
    };

    const attach = (slot: ChildSlot) => {
      slot.receive = (frame: EngineWorkerToHostFrame) => {
        if (frame.type !== 'ready') receivedAfterReady = true;
        receive?.(frame);
      };
    };

    const flushPending = (slot: ChildSlot) => {
      while (pendingFrames.length) dispatchFrame(slot, pendingFrames.shift()!);
    };

    attach(current);

    const exited = (async () => {
      while (true) {
        const outcome = await Promise.race([
          current.exited.then(exit => ({ kind: 'exit' as const, exit })),
          jobDone.promise.then(exit => ({ kind: 'release' as const, exit })),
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
            engine.emitTrace({
              cat: 'runner',
              event: 'runner.cold_fork',
              level: 'warn',
              ok: true,
              reason: 'fallback',
              detail: { pid: current.pid ?? null, prewarmOutcome: 'fallback' },
            }, extraTrace);
            attach(current);
            flushPending(current);
          } catch (err: unknown) {
            triggerReplenish();
            return { code: null, signal: null, error: err instanceof Error ? err.message : String(err) };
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
      get workerInitMs() { return isReused ? 0 : current.workerInitMs; },
      get readyPromise() { return current.readyPromise; },
      exited,
      send(frame: EngineFrame | Record<string, unknown>) {
        if (killed || released || engine.closed) return;
        const rec = frame as Record<string, unknown>;
        if (rec?.type === 'start') {
          try {
            if (typeof rec.preloadCode === 'string' && rec.preloadCode.length > 0 && rec.preloadTrusted !== true) {
              assertNoModuleImports(rec.preloadCode, { isAsyncRoot: false });
            }
            if (typeof rec.code === 'string') {
              assertNoModuleImports(rec.code, { isAsyncRoot: true });
            }
          } catch (err: unknown) {
            const text = err instanceof Error ? err.message : String(err);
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
      kill(reason?: string) {
        if (killed || released) return;
        killed = true;
        const pid = current.pid ?? null;
        current.receive = null;
        current.kill();
        if (reason !== '__runner_traced__') {
          engine.emitTrace({
            cat: 'runner',
            event: 'runner.kill',
            level: 'warn',
            ok: false,
            reason: reason ?? 'killed',
            detail: { pid },
          }, extraTrace);
        }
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
