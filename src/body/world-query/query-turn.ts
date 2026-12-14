import { setImmediate as yieldTurn } from 'node:timers/promises';
import { ContractError, ERROR_CODES as E } from '../../contracts/index.js';
import type { OperationContextLike, QueryTurnLike, QueryTurnStats } from './types.js';

export type QueryScope = { epoch: number; dimension: string };

export function createQueryTurn(
  ctx: OperationContextLike | null | undefined,
  syncScope: () => QueryScope,
  yieldBudgetMs: number,
): { turn: QueryTurn; startScope: QueryScope } {
  let startScope: QueryScope | null = null;
  const checkContext = (): void => {
    if (ctx?.signal?.aborted) {
      throw ctx.signal.reason instanceof ContractError
        ? ctx.signal.reason
        : new ContractError(E.INTERRUPTED, 'WorldQuery aborted.');
    }
    ctx?.guard?.();
    if (startScope) {
      const curScope = syncScope();
      if (curScope.epoch !== startScope.epoch || curScope.dimension !== startScope.dimension) {
        throw new ContractError(E.EPOCH_STALE, 'World scope changed during WorldQuery.');
      }
    }
  };
  checkContext();
  const turn = new QueryTurn({ yieldBudgetMs, checkContext });
  startScope = syncScope();
  return { turn, startScope };
}

export interface QueryTurnOptions {
  yieldBudgetMs: number;
  checkContext: () => void;
  now?: () => number;
  yieldFn?: () => Promise<void>;
}

/**
 * Shared slice timer, cooperative yield budget, and context/scope re-check
 * controller spanning a single async WorldQuery from initial setup through
 * scanning, clustering, exposure picking, and final result formatting.
 *
 * Wait/resume time spent suspended in `yieldFn()` is tracked separately in
 * `waitMs` so it never inflates `computeMs` or `maxSyncSliceMs`.
 */
export class QueryTurn implements QueryTurnLike {
  readonly yieldBudgetMs: number;
  private readonly _checkContext: () => void;
  private readonly _now: () => number;
  private readonly _yieldFn: () => Promise<void>;
  private _sliceStart: number;
  private _activeSlice: boolean;
  maxSyncSliceMs = 0;
  yieldCount = 0;
  computeMs = 0;
  waitMs = 0;

  constructor({
    yieldBudgetMs,
    checkContext,
    now = () => performance.now(),
    yieldFn = yieldTurn,
  }: QueryTurnOptions) {
    this.yieldBudgetMs = Math.max(0.5, yieldBudgetMs);
    this._checkContext = checkContext;
    this._now = now;
    this._yieldFn = yieldFn;
    this._sliceStart = this._now();
    this._activeSlice = true;
  }

  sliceElapsed(): number {
    if (!this._activeSlice) return 0;
    return Math.max(0, this._now() - this._sliceStart);
  }

  shouldYield(): boolean {
    return this.sliceElapsed() >= this.yieldBudgetMs;
  }

  async yieldNow(): Promise<void> {
    const beforeYield = this._now();
    if (this._activeSlice) {
      const sliceMs = Math.max(0, beforeYield - this._sliceStart);
      this.computeMs += sliceMs;
      if (sliceMs > this.maxSyncSliceMs) this.maxSyncSliceMs = sliceMs;
      this._activeSlice = false;
    }
    this.yieldCount++;
    await this._yieldFn();
    const resumedAt = this._now();
    this.waitMs += Math.max(0, resumedAt - beforeYield);
    this._sliceStart = resumedAt;
    this._activeSlice = true;
    this._checkContext();
  }

  async maybeYield(force = false): Promise<boolean> {
    if (!force && !this.shouldYield()) return false;
    await this.yieldNow();
    return true;
  }

  finish(): QueryTurnStats {
    this._checkContext();
    if (this._activeSlice) {
      const sliceMs = Math.max(0, this._now() - this._sliceStart);
      this.computeMs += sliceMs;
      if (sliceMs > this.maxSyncSliceMs) this.maxSyncSliceMs = sliceMs;
      this._activeSlice = false;
    }
    return {
      maxSyncSliceMs: this.maxSyncSliceMs,
      yieldCount: this.yieldCount,
      computeMs: this.computeMs,
      waitMs: this.waitMs,
    };
  }
}
