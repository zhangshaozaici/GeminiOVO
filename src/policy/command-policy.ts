import { ERROR_CODES, ContractError, LIMITS } from '../contracts/index.js';

/**
 * Single exit gate for every outbound chat message.
 * In pure survival mode (`cheatShortcuts = false`), zero slash commands are emitted.
 */
export class CommandPolicy {
  _cheatShortcuts: boolean;
  _sayMinIntervalMs: number;
  _clock: () => number;
  _lastSayAt: number;

  constructor({ cheatShortcuts = false, sayMinIntervalMs = LIMITS.SAY_MIN_INTERVAL_MS, clock = Date.now }: { cheatShortcuts?: boolean; sayMinIntervalMs?: number; clock?: () => number } = {}) {
    this._cheatShortcuts = Boolean(cheatShortcuts);
    this._sayMinIntervalMs = sayMinIntervalMs;
    this._clock = clock;
    this._lastSayAt = -Infinity;
  }

  get cheatShortcuts() {
    return this._cheatShortcuts;
  }

  validatePlainChat(text: unknown, { recordRateLimit = true } = {}): string {
    if (typeof text !== 'string') {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Chat text must be a string.');
    }
    if (/[\x00-\x1f\x7f\u00a7]/.test(text)) {
      throw new ContractError(
        ERROR_CODES.POLICY_DENIED,
        'Chat text must be a single line without control characters or formatting codes.'
      );
    }
    const trimmed = text.trim();
    if (!trimmed) {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Chat text must not be empty.');
    }
    if (trimmed.startsWith('/')) {
      throw new ContractError(
        ERROR_CODES.POLICY_DENIED,
        'Plain say() forbids leading "/" commands.',
        { hint: 'Use typed capabilities; never emit slash commands through say().' }
      );
    }
    if (trimmed.length > LIMITS.SAY_MAX_CHARS) {
      throw new ContractError(
        ERROR_CODES.BAD_ARGUMENT,
        `Chat text exceeds ${LIMITS.SAY_MAX_CHARS} characters.`
      );
    }
    if (recordRateLimit) {
      const now = this._clock();
      if (now - this._lastSayAt < this._sayMinIntervalMs) {
        throw new ContractError(ERROR_CODES.LIMIT_EXCEEDED, 'Chat rate limit reached.', {
          retryable: true,
          hint: `Wait at least ${this._sayMinIntervalMs}ms between say() calls.`,
        });
      }
      this._lastSayAt = now;
    }
    return trimmed;
  }

  dispatchPlainChat<T>(text: unknown, send: (line: string) => T): T {
    const previous = this._lastSayAt;
    const line = this.validatePlainChat(text);
    const at = this._lastSayAt;
    const failed = (error: unknown): never => {
      if (this._lastSayAt === at) this._lastSayAt = previous;
      throw error;
    };
    try {
      const result = send(line);
      const maybeThenable = result as { then?: unknown } | null | undefined;
      return typeof maybeThenable?.then === 'function' ? (Promise.resolve(result).catch(failed) as T) : result;
    } catch (error) {
      return failed(error);
    }
  }
}
