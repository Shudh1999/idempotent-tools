import type { StoredError } from './errors.js';

/** What a store keeps for one idempotency key. */
export interface IdempotencyRecord {
  /** `"in_progress"` while a call holds the lock, `"completed"` once its outcome is saved. */
  status: 'in_progress' | 'completed';
  /** Random token of the call that owns the lock. */
  owner: string;
  /** Epoch ms after which an in-progress lock counts as abandoned. */
  lockExpiresAt: number;
  /** Hash of the arguments, used to detect a key reused for different arguments. */
  fingerprint: string;
  /** Epoch ms when the record was created. */
  createdAt: number;
  /** Serialized result, when the call succeeded. */
  result?: string;
  /** Stored failure, when the call failed and `cacheErrors` allowed storing it. */
  error?: StoredError;
}

export type AcquireResult =
  /** No usable record existed. The caller now owns the lock and must run the action. */
  | { status: 'acquired' }
  /** A previous owner's lock had expired without completing. The caller now owns the lock. */
  | { status: 'taken_over'; previous: IdempotencyRecord }
  /** A finished outcome exists. Return it instead of running again. */
  | { status: 'completed'; record: IdempotencyRecord }
  /** Another call holds a live lock. Wait and try again. */
  | { status: 'in_progress'; record: IdempotencyRecord };

/**
 * Storage backend. Every method must be atomic for a single key.
 * `now` is passed in so that all backends share one clock source.
 */
export interface IdempotencyStore {
  /** Create an in-progress record owned by `record.owner`, unless a live or completed one exists. */
  acquire(key: string, record: IdempotencyRecord, ttlMs: number, now: number): Promise<AcquireResult>;
  /** Replace the in-progress record with a completed one, only if `owner` still owns it. Returns false if the lock was lost. */
  complete(key: string, owner: string, record: IdempotencyRecord, ttlMs: number): Promise<boolean>;
  /** Push the lock expiry forward, only if `owner` still owns the in-progress record. */
  extend(key: string, owner: string, lockExpiresAt: number): Promise<boolean>;
  /** Delete the in-progress record, only if `owner` still owns it. */
  release(key: string, owner: string): Promise<void>;
  /** Read a record, or undefined if missing or expired. */
  get(key: string, now: number): Promise<IdempotencyRecord | undefined>;
  /** Delete a record regardless of owner. */
  delete(key: string): Promise<void>;
}
