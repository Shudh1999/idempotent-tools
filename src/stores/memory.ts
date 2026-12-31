import type { AcquireResult, IdempotencyRecord, IdempotencyStore } from '../store.js';

export interface MemoryStoreOptions {
  /** Most records to keep. Expired records are removed first, then the oldest. Default 10,000. */
  maxEntries?: number;
}

/**
 * In-process store. Good for tests, scripts and single-process agents.
 * Use the Redis or MongoDB store when more than one process or server can run the same tool.
 */
export function memoryStore(options: MemoryStoreOptions = {}): IdempotencyStore & { size(): number; clear(): void } {
  const maxEntries = options.maxEntries ?? 10_000;
  const map = new Map<string, { record: IdempotencyRecord; expiresAt: number }>();

  const live = (key: string, now: number) => {
    const entry = map.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      map.delete(key);
      return undefined;
    }
    return entry;
  };

  const put = (key: string, record: IdempotencyRecord, expiresAt: number) => {
    map.delete(key);
    map.set(key, { record: structuredClone(record), expiresAt });
    if (map.size > maxEntries) {
      const now = Date.now();
      for (const [k, v] of map) if (v.expiresAt <= now) map.delete(k);
      while (map.size > maxEntries) map.delete(map.keys().next().value as string);
    }
  };

  return {
    async acquire(key, record, ttlMs, now): Promise<AcquireResult> {
      const entry = live(key, now);
      if (!entry) {
        put(key, record, now + ttlMs);
        return { status: 'acquired' };
      }
      const existing = structuredClone(entry.record);
      if (existing.status === 'completed') return { status: 'completed', record: existing };
      if (existing.lockExpiresAt <= now) {
        put(key, record, now + ttlMs);
        return { status: 'taken_over', previous: existing };
      }
      return { status: 'in_progress', record: existing };
    },
    async complete(key, owner, record, ttlMs) {
      const entry = map.get(key);
      if (!entry || entry.record.owner !== owner || entry.record.status !== 'in_progress') return false;
      put(key, record, record.createdAt + ttlMs);
      return true;
    },
    async extend(key, owner, lockExpiresAt) {
      const entry = map.get(key);
      if (!entry || entry.record.owner !== owner || entry.record.status !== 'in_progress') return false;
      entry.record.lockExpiresAt = lockExpiresAt;
      return true;
    },
    async release(key, owner) {
      const entry = map.get(key);
      if (entry && entry.record.owner === owner && entry.record.status === 'in_progress') map.delete(key);
    },
    async get(key, now) {
      const entry = live(key, now);
      return entry ? structuredClone(entry.record) : undefined;
    },
    async delete(key) {
      map.delete(key);
    },
    size: () => map.size,
    clear: () => map.clear(),
  };
}
