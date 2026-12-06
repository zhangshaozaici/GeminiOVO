import { ERROR_CODES, ContractError, LIMITS } from '../contracts/index.js';

type ShortcutBuilder = (params: Record<string, unknown>) => string;

const TYPED_SHORTCUT_BUILDERS: Readonly<Record<string, ShortcutBuilder>> = Object.freeze(Object.assign(Object.create(null), {
  locate_structure: ({ target }: Record<string, unknown>) => {
    assertSafeToken(target, 'target');
    return `/locate structure ${target}`;
  },
  locate_biome: ({ target }: Record<string, unknown>) => {
    assertSafeToken(target, 'target');
    return `/locate biome ${target}`;
  },
  tp_coords: ({ x, y, z }: Record<string, unknown>) => {
    for (const [k, v] of [['x', x], ['y', y], ['z', z]] as const) {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new ContractError(ERROR_CODES.BAD_ARGUMENT, `tp_coords "${k}" must be finite.`);
      }
    }
    return `/tp @s ${x} ${y} ${z}`;
  },
  blueprint_setblock: ({ x, y, z, blockState }: Record<string, unknown>) => {
    for (const [k, v] of [['x', x], ['y', y], ['z', z]] as const) {
      if (!Number.isSafeInteger(v)) {
        throw new ContractError(ERROR_CODES.BAD_ARGUMENT, `blueprint_setblock "${k}" must be an integer.`);
      }
    }
    assertSafeBlockState(blockState);
    return `/setblock ${x} ${y} ${z} ${blockState}`;
  },
  blueprint_clear: ({ item, count }: Record<string, unknown>) => {
    assertSafeToken(item, 'item');
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > 2304) {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'blueprint_clear "count" must be an integer in [1, 2304].');
    }
    return `/clear @s ${item} ${count}`;
  },
}));

/**
 * Single exit gate for every outbound chat message and typed game command.
 * In pure survival mode (`cheatShortcuts = false`), zero slash commands are emitted.
 */
export class CommandPolicy {
  _cheatShortcuts: boolean;
  _sayMinIntervalMs: number;
  _clock: () => number;
  _lastSayAt: number;
  _audit: Array<{ kind: string; command: string; at: number }>;

  constructor({ cheatShortcuts = false, sayMinIntervalMs = LIMITS.SAY_MIN_INTERVAL_MS, clock = Date.now }: { cheatShortcuts?: boolean; sayMinIntervalMs?: number; clock?: () => number } = {}) {
    this._cheatShortcuts = Boolean(cheatShortcuts);
    this._sayMinIntervalMs = sayMinIntervalMs;
    this._clock = clock;
    this._lastSayAt = -Infinity;
    this._audit = [];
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

  authorizeTypedShortcut(kind: unknown, params?: Record<string, unknown>): string {
    if (!this._cheatShortcuts) {
      throw new ContractError(
        ERROR_CODES.CHEAT_DISABLED,
        `Typed shortcut "${String(kind)}" is blocked while cheat_shortcuts is false.`,
        { hint: 'Use pure survival physical actions or ask the local user to enable cheat_shortcuts in local config.' }
      );
    }
    const builder =
      typeof kind === 'string' && Object.hasOwn(TYPED_SHORTCUT_BUILDERS, kind)
        ? TYPED_SHORTCUT_BUILDERS[kind]
        : null;
    if (!builder) {
      throw new ContractError(
        ERROR_CODES.POLICY_DENIED,
        `Unsupported shortcut kind "${String(kind)}". Arbitrary slash command strings are forbidden.`
      );
    }
    const command = builder(params ?? {});
    this._audit.push({ kind: kind as string, command, at: this._clock() });
    if (this._audit.length > 64) this._audit.shift();
    return command;
  }

  getAuditLog() {
    return this._audit.map((x) => ({ ...x }));
  }
}

function assertSafeToken(val: unknown, name: string): asserts val is string {
  if (typeof val !== 'string' || !/^[a-z0-9_:#.-]{1,128}$/i.test(val)) {
    throw new ContractError(ERROR_CODES.BAD_ARGUMENT, `Invalid "${name}" identifier.`);
  }
}

function assertSafeBlockState(val: unknown): asserts val is string {
  if (typeof val !== 'string' || !/^[a-z0-9_:.[\]=,-]{1,256}$/i.test(val)) {
    throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Invalid blockState string.');
  }
}
