/** Base class for every error this library throws. */
export class IdempotencyError extends Error {
  readonly key: string | undefined;
  constructor(message: string, key?: string) {
    super(message);
    this.name = new.target.name;
    this.key = key;
  }
}

/** Another call with the same key is still running and did not finish within `waitTimeout`. */
export class IdempotencyInFlightError extends IdempotencyError {}

/**
 * The same caller-provided key was used with different arguments.
 * This usually means two different actions were given one key by mistake.
 */
export class IdempotencyConflictError extends IdempotencyError {}

/**
 * A previous attempt started but never finished (for example the process crashed),
 * and `onUnknownOutcome` is `"throw"`. The side effect may or may not have happened.
 */
export class IdempotencyUnknownOutcomeError extends IdempotencyError {}

/** A failure that was stored by `cacheErrors` and is now thrown again for a repeated call. */
export class CachedToolError extends Error {
  readonly key: string;
  readonly originalName: string;
  readonly code: unknown;
  constructor(stored: StoredError, key: string) {
    super(stored.message);
    this.name = 'CachedToolError';
    this.originalName = stored.name;
    this.code = stored.code;
    this.key = key;
  }
}

export interface StoredError {
  name: string;
  message: string;
  code?: unknown;
}
