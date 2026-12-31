// A separate OS process that runs one idempotent "place_order" call against a shared store.
// Usage: node worker.mjs <redis|mongodb> <runId> <normal|crash-after-effect> [sku]
import { createIdempotency, idempotencyKey } from 'idempotent-tools';

const [, , backend, runId, mode, sku = 'pizza'] = process.argv;
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
const MONGODB_URL = process.env.MONGODB_URL ?? 'mongodb://127.0.0.1:27017';

let store, recordEffect, findEffect, close;
if (backend === 'redis') {
  const { Redis } = await import('ioredis');
  const { redisStore } = await import('idempotent-tools/redis');
  const redis = new Redis(REDIS_URL);
  store = redisStore({ client: redis });
  // The "payment provider": remembers each charge by its idempotency key.
  recordEffect = async (key, orderId) => {
    await redis.incr(`effects:${runId}:count`);
    await redis.hset(`effects:${runId}:byKey`, key, orderId);
  };
  findEffect = (key) => redis.hget(`effects:${runId}:byKey`, key);
  close = () => redis.quit();
} else {
  const { MongoClient } = await import('mongodb');
  const { mongoStore } = await import('idempotent-tools/mongodb');
  const client = await new MongoClient(MONGODB_URL).connect();
  const db = client.db('idempotent_tools_procs');
  store = mongoStore({ collection: db.collection(`idem_${runId}`) });
  const effects = db.collection(`effects_${runId}`);
  recordEffect = (key, orderId) => effects.insertOne({ key, orderId });
  findEffect = async (key) => (await effects.findOne({ key }))?.orderId ?? null;
  close = () => client.close();
}

const idem = createIdempotency({ store, prefix: `idem:${runId}:`, lockTtl: 600, waitTimeout: '20s' });

const placeOrder = idem.wrap(
  'place_order',
  async (args) => {
    const orderId = `ord_${process.pid}`;
    await new Promise((r) => setTimeout(r, 300));
    await recordEffect(idempotencyKey(), orderId);
    if (mode === 'crash-after-effect') {
      process.stdout.write('EFFECT_DONE\n');
      await new Promise(() => {}); // hang until killed, before the result is saved
    }
    return { orderId, sku: args.sku };
  },
  {
    // After a crash, ask the provider whether this order already went through.
    recover: async (args, info) => {
      const orderId = await findEffect(info.key);
      return orderId ? { result: { orderId, sku: args.sku, recovered: true } } : undefined;
    },
  },
);

if (mode === 'crash-after-effect') process.stdout.write('STARTED\n');
const result = await placeOrder({ sku });
process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
await close();
