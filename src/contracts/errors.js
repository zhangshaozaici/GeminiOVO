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
  UNCONFIRMED_EFFECT: 'UNCONFIRMED_EFFECT',
  INTERRUPTED: 'INTERRUPTED',
  LIMIT_EXCEEDED: 'LIMIT_EXCEEDED',
  TIMEOUT: 'TIMEOUT',
  BODY_BUSY: 'BODY_BUSY',
  BODY_DIRTY: 'BODY_DIRTY',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
});

export class ContractError extends Error {
  constructor(code, message, { retryable = false, hint = null, details = null } = {}) {
    super(message);
    this.name = 'ContractError';
    this.code = code;
    this.retryable = Boolean(retryable);
    this.hint = hint;
    this.details = details;
  }

  toJSON() {
    const out = {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
    if (this.hint) out.hint = this.hint;
    if (this.details !== null && this.details !== undefined) out.details = this.details;
    return out;
  }
}

export function normalizeError(err, fallbackCode = ERROR_CODES.INTERNAL_ERROR) {
  if (err instanceof ContractError) return err.toJSON();
  if (err && typeof err === 'object' && typeof err.code === 'string' && typeof err.message === 'string') {
    const out = {
      code: err.code,
      message: err.message,
      retryable: Boolean(err.retryable),
    };
    if (err.hint) out.hint = String(err.hint);
    if (err.details !== undefined) out.details = err.details;
    return out;
  }
  return {
    code: fallbackCode,
    message: err instanceof Error ? err.message : String(err ?? 'Unknown error'),
    retryable: false,
  };
}
