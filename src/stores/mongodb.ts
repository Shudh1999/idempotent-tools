import type { AcquireResult, IdempotencyRecord, IdempotencyStore } from '../store.js';

/** The parts of a MongoDB `Collection` this store uses. A real `Collection` from the `mongodb` driver (v5 or later) fits. */
export interface MongoCollectionLike {
  insertOne(doc: any): Promise<unknown>;
  findOne(filter: any): Promise<any>;
  findOneAndUpdate(filter: any, update: any, options: any): Promise<any>;
  updateOne(filter: any, update: any): Promise<{ matchedCount?: number; modifiedCount?: number }>;
  deleteOne(filter: any): Promise<unknown>;
  createIndex(spec: any, options?: any): Promise<unknown>;
}

export interface MongoStoreOptions {
  /** The collection to use, for example `db.collection('idempotency')`. */
  collection: MongoCollectionLike;
  /** Create the TTL index on `expiresAt` the first time the store is used. Default true. */
  createIndexes?: boolean;
}

interface Doc {
  _id: string;
  status: 'in_progress' | 'completed';
  owner: string;
  lockExpiresAt: Date;
  fingerprint: string;
  createdAt: Date;
  expiresAt: Date;
  result?: string;
  error?: IdempotencyRecord['error'];
}

const toDoc = (key: string, r: IdempotencyRecord, expiresAt: number): Doc => ({
  _id: key,
  status: r.status,
  owner: r.owner,
  lockExpiresAt: new Date(r.lockExpiresAt),
  fingerprint: r.fingerprint,
  createdAt: new Date(r.createdAt),
  expiresAt: new Date(expiresAt),
  ...(r.result !== undefined ? { result: r.result } : {}),
  ...(r.error !== undefined ? { error: r.error } : {}),
});

const fromDoc = (d: Doc): IdempotencyRecord => ({
  status: d.status,
  owner: d.owner,
  lockExpiresAt: new Date(d.lockExpiresAt).getTime(),
  fingerprint: d.fingerprint,
  createdAt: new Date(d.createdAt).getTime(),
  ...(d.result != null ? { result: d.result } : {}),
  ...(d.error != null ? { error: d.error } : {}),
});

const isDuplicateKey = (error: unknown) => (error as { code?: number })?.code === 11000;

/**
 * Store records in MongoDB, keyed by `_id`. A TTL index removes old records
 * (MongoDB deletes expired documents about once a minute; expired records are ignored before that).
 */
export function mongoStore(options: MongoStoreOptions): IdempotencyStore {
  const col = options.collection;
  let indexes: Promise<unknown> | undefined;
  const ready = () => {
    if (options.createIndexes === false) return Promise.resolve();
    indexes ??= col.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'idempotent_tools_ttl' }).catch((error) => {
      indexes = undefined;
      throw error;
    });
    return indexes;
  };

  return {
    async acquire(key, record, ttlMs, now): Promise<AcquireResult> {
      await ready();
      const doc = toDoc(key, record, now + ttlMs);
      const nowDate = new Date(now);
      for (let i = 0; i < 5; i++) {
        try {
          await col.insertOne(doc);
          return { status: 'acquired' };
        } catch (error) {
          if (!isDuplicateKey(error)) throw error;
        }
        // A record exists. Take it over if it has expired or its lock was abandoned.
        const { _id, ...fields } = doc;
        const previous = (await col.findOneAndUpdate(
          { _id: key, $or: [{ expiresAt: { $lte: nowDate } }, { status: 'in_progress', lockExpiresAt: { $lte: nowDate } }] },
          { $set: fields, $unset: { result: '', error: '' } },
          { returnDocument: 'before' },
        )) as Doc | null;
        if (previous) {
          const expired = new Date(previous.expiresAt).getTime() <= now;
          return expired ? { status: 'acquired' } : { status: 'taken_over', previous: fromDoc(previous) };
        }
        const current = (await col.findOne({ _id: key })) as Doc | null;
        if (!current) continue; // deleted in between; try again
        const rec = fromDoc(current);
        return rec.status === 'completed' ? { status: 'completed', record: rec } : { status: 'in_progress', record: rec };
      }
      throw new Error('idempotent-tools: could not acquire the MongoDB record after several tries.');
    },
    async complete(key, owner, record, ttlMs) {
      const { _id, ...fields } = toDoc(key, record, record.createdAt + ttlMs);
      const unset = record.error === undefined ? { error: '' } : { result: '' };
      const res = await col.updateOne({ _id: key, owner, status: 'in_progress' }, { $set: fields, $unset: unset });
      return (res.matchedCount ?? 0) === 1;
    },
    async extend(key, owner, lockExpiresAt) {
      const res = await col.updateOne({ _id: key, owner, status: 'in_progress' }, { $set: { lockExpiresAt: new Date(lockExpiresAt) } });
      return (res.matchedCount ?? 0) === 1;
    },
    async release(key, owner) {
      await col.deleteOne({ _id: key, owner, status: 'in_progress' });
    },
    async get(key, now) {
      const doc = (await col.findOne({ _id: key })) as Doc | null;
      if (!doc || new Date(doc.expiresAt).getTime() <= now) return undefined;
      return fromDoc(doc);
    },
    async delete(key) {
      await col.deleteOne({ _id: key });
    },
  };
}
