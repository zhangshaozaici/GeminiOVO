export const ERROR_CODES = Object.freeze({
  NOT_CONNECTED: 'NOT_CONNECTED',
  EPOCH_STALE: 'EPOCH_STALE',
  VERSION_MISMATCH: 'VERSION_MISMATCH',
  AUTH_FAILED: 'AUTH_FAILED',
  BAD_ARGUMENT: 'BAD_ARGUMENT',
  REQUEST_CONFLICT: 'REQUEST_CONFLICT',
  API_UNKNOWN: 'API_UNKNOWN',
  POLICY_DENIED: 'POLICY_DENIED',
  CHEAT_DISABLED: 'CHEAT_DISABLED',
  PROTECTED_REGION: 'PROTECTED_REGION',
  OUT_OF_REACH: 'OUT_OF_REACH',
  NO_PATH: 'NO_PATH',
  NO_PLACEMENT_POSE: 'NO_PLACEMENT_POSE',
  OBJECTIVE_BLOCKED: 'OBJECTIVE_BLOCKED',
  UNCONFIRMED_EFFECT: 'UNCONFIRMED_EFFECT',
  INTERRUPTED: 'INTERRUPTED',
  LIMIT_EXCEEDED: 'LIMIT_EXCEEDED',
  TIMEOUT: 'TIMEOUT',
  BODY_BUSY: 'BODY_BUSY',
  BODY_DIRTY: 'BODY_DIRTY',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const);

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export interface NormalizedError {
  code: string;
  message: string;
  retryable: boolean;
  hint?: string;
  details?: unknown;
}

export interface ContractErrorOptions {
  retryable?: boolean;
  hint?: string | null;
  details?: unknown;
}

export class ContractError extends Error {
  code: string;
  retryable: boolean;
  hint: string | null;
  details: unknown;

  constructor(code: string, message: string, { retryable = false, hint = null, details = null }: ContractErrorOptions = {}) {
    super(message);
    this.name = 'ContractError';
    this.code = code;
    this.retryable = Boolean(retryable);
    this.hint = hint;
    this.details = details;
  }

  toJSON(): NormalizedError {
    const out: NormalizedError = {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
    if (this.hint) out.hint = this.hint;
    if (this.details !== null && this.details !== undefined) out.details = this.details;
    return out;
  }
}

export function normalizeError(err: unknown, fallbackCode: string = ERROR_CODES.INTERNAL_ERROR): NormalizedError {
  if (err instanceof ContractError) return err.toJSON();
  const obj = err as Record<string, unknown> | null | undefined;
  if (obj && typeof obj === 'object' && typeof obj.code === 'string' && typeof obj.message === 'string') {
    const out: NormalizedError = {
      code: obj.code,
      message: obj.message,
      retryable: Boolean(obj.retryable),
    };
    if (obj.hint) out.hint = String(obj.hint);
    if (obj.details !== undefined) out.details = obj.details;
    return out;
  }
  return {
    code: fallbackCode,
    message: err instanceof Error ? err.message : String(err ?? 'Unknown error'),
    retryable: false,
  };
}
