import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mongoStore } from '../../src/mongodb.js';
import { behaviorSuite } from '../suites/behavior.js';
import { storeContract } from '../suites/contract.js';
import { MONGODB_URL, uniq } from './env.js';

const client = new MongoClient(MONGODB_URL, { serverSelectionTimeoutMS: 5_000 });
const db = () => client.db('idempotent_tools_test');

beforeAll(async () => {
  await client.connect();
});
afterAll(async () => {
  await db().dropDatabase();
  await client.close();
});

const fresh = () => mongoStore({ collection: db().collection(`c_${uniq()}`) });

behaviorSuite('mongodb', fresh);
storeContract('mongodb', fresh);

describe('mongodb specifics', () => {
  it('creates a TTL index on expiresAt', async () => {
    const col = db().collection(`c_${uniq()}`);
    const store = mongoStore({ collection: col });
    const now = Date.now();
    await store.acquire('k', { status: 'in_progress', owner: 'a', lockExpiresAt: now + 1000, fingerprint: 'f', createdAt: now }, 60_000, now);
    const ttl = (await col.indexes()).find((i) => i.name === 'idempotent_tools_ttl');
    expect(ttl?.expireAfterSeconds).toBe(0);
    expect(ttl?.key).toEqual({ expiresAt: 1 });
  });

  it('treats a completed record past expiresAt as gone even before MongoDB deletes it', async () => {
    const store = fresh();
    const now = Date.now();
    await store.acquire('k', { status: 'in_progress', owner: 'a', lockExpiresAt: now + 1000, fingerprint: 'f', createdAt: now - 10_000 }, 5_000, now - 10_000);
    await store.complete('k', 'a', { status: 'completed', owner: 'a', lockExpiresAt: 0, fingerprint: 'f', createdAt: now - 10_000, result: 'r' }, 5_000);
    expect(await store.get('k', now)).toBeUndefined();
    const res = await store.acquire('k', { status: 'in_progress', owner: 'b', lockExpiresAt: now + 1000, fingerprint: 'f', createdAt: now }, 5_000, now);
    expect(res.status).toBe('acquired');
    const doc = await store.get('k', now);
    expect(doc?.owner).toBe('b');
    expect(doc?.result).toBeUndefined();
  });
});
