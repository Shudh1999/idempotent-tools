import { Redis } from 'ioredis';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { redisStore } from '../../src/redis.js';
import { behaviorSuite } from '../suites/behavior.js';
import { storeContract } from '../suites/contract.js';
import { REDIS_URL, uniq } from './env.js';
import type { IdempotencyStore } from '../../src/index.js';

const ioredis = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 2 });
const nodeRedis = createClient({ url: REDIS_URL });

beforeAll(async () => {
  await ioredis.connect();
  await nodeRedis.connect();
});
afterAll(async () => {
  ioredis.disconnect();
  await nodeRedis.quit();
});

// Each store gets its own key prefix by wrapping keys, so tests never see each other's records.
const isolated = (store: IdempotencyStore): IdempotencyStore => {
  const p = `t:${uniq()}:`;
  return {
    acquire: (k, r, t, n) => store.acquire(p + k, r, t, n),
    complete: (k, o, r, t) => store.complete(p + k, o, r, t),
    extend: (k, o, l) => store.extend(p + k, o, l),
    release: (k, o) => store.release(p + k, o),
    get: (k, n) => store.get(p + k, n),
    delete: (k) => store.delete(p + k),
  };
};

behaviorSuite('redis (ioredis)', () => isolated(redisStore({ client: ioredis })));
storeContract('redis (ioredis)', () => isolated(redisStore({ client: ioredis })));
behaviorSuite('redis (node-redis)', () => isolated(redisStore({ client: nodeRedis })));
storeContract('redis (node-redis)', () => isolated(redisStore({ client: nodeRedis })));
storeContract('redis (custom eval)', () =>
  isolated(redisStore({ eval: (script, keys, args) => ioredis.eval(script, keys.length, ...keys, ...args) })),
);

describe('redis specifics', () => {
  it('sets a real Redis expiry on records', async () => {
    const store = redisStore({ client: ioredis });
    const key = `t:${uniq()}`;
    const now = Date.now();
    await store.acquire(key, { status: 'in_progress', owner: 'a', lockExpiresAt: now + 1000, fingerprint: 'f', createdAt: now }, 5_000, now);
    const pttl = await ioredis.pttl(key);
    expect(pttl).toBeGreaterThan(3_000);
    expect(pttl).toBeLessThanOrEqual(5_000);
    await store.extend(key, 'a', now + 2_000);
    expect(await ioredis.pttl(key)).toBeGreaterThan(3_000); // extend keeps the record ttl
  });
  it('rejects an unknown client', () => {
    expect(() => redisStore({ client: {} })).toThrow(/unsupported Redis client/);
    expect(() => redisStore({})).toThrow(/needs a `client`/);
  });
});
