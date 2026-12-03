import { ERROR_CODES, ContractError, LIMITS } from '../contracts/index.js';

const TYPED_SHORTCUT_BUILDERS = Object.freeze(Object.assign(Object.create(null), {
  locate_structure: ({ target }: any) => {
    assertSafeToken(target, 'target');
    return `/locate structure ${target}`;
  },
  locate_biome: ({ target }: any) => {
    assertSafeToken(target, 'target');
    return `/locate biome ${target}`;
  },
  tp_coords: ({ x, y, z }: any) => {
    for (const [k, v] of [['x', x], ['y', y], ['z', z]]) {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new ContractError(ERROR_CODES.BAD_ARGUMENT, `tp_coords "${k}" must be finite.`);
      }
    }
    return `/tp @s ${x} ${y} ${z}`;
  },
  blueprint_setblock: ({ x, y, z, blockState }: any) => {
    for (const [k, v] of [['x', x], ['y', y], ['z', z]]) {
      if (!Number.isSafeInteger(v)) {
        throw new ContractError(ERROR_CODES.BAD_ARGUMENT, `blueprint_setblock "${k}" must be an integer.`);
      }
    }
    assertSafeBlockState(blockState);
    return `/setblock ${x} ${y} ${z} ${blockState}`;
  },
  blueprint_clear: ({ item, count }: any) => {
    assertSafeToken(item, 'item');
    if (!Number.isSafeInteger(count) || count < 1 || count > 2304) {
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

  validatePlainChat(text: any, { recordRateLimit = true } = {}) {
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

  dispatchPlainChat(text: any, send: any) {
    const previous = this._lastSayAt;
    const line = this.validatePlainChat(text);
    const at = this._lastSayAt;
    const failed = (error: any) => {
      if (this._lastSayAt === at) this._lastSayAt = previous;
      throw error;
    };
    try {
      const result = send(line);
      return typeof result?.then === 'function' ? Promise.resolve(result).catch(failed) : result;
    } catch (error) {
      return failed(error);
    }
  }

  authorizeTypedShortcut(kind: any, params: any) {
    if (!this._cheatShortcuts) {
      throw new ContractError(
        ERROR_CODES.CHEAT_DISABLED,
        `Typed shortcut "${kind}" is blocked while cheat_shortcuts is false.`,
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
        `Unsupported shortcut kind "${kind}". Arbitrary slash command strings are forbidden.`
      );
    }
    const command = builder(params ?? {});
    this._audit.push({ kind, command, at: this._clock() });
    if (this._audit.length > 64) this._audit.shift();
    return command;
  }

  getAuditLog() {
    return this._audit.map((x) => ({ ...x }));
  }
}

function assertSafeToken(val: any, name: any) {
  if (typeof val !== 'string' || !/^[a-z0-9_:#.-]{1,128}$/i.test(val)) {
    throw new ContractError(ERROR_CODES.BAD_ARGUMENT, `Invalid "${name}" identifier.`);
  }
}

function assertSafeBlockState(val: any) {
  if (typeof val !== 'string' || !/^[a-z0-9_:.[\]=,-]{1,256}$/i.test(val)) {
    throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Invalid blockState string.');
  }
}
