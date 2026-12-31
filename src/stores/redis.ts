import type { AcquireResult, IdempotencyRecord, IdempotencyStore } from '../store.js';

/** Runs a Lua script. Use this to plug in any Redis client (for example Upstash). */
export type RedisEval = (script: string, keys: string[], args: string[]) => Promise<unknown>;

export interface RedisStoreOptions {
  /**
   * A connected client from `ioredis` (including Cluster) or `redis` (node-redis v4 or later).
   * Leave it out and pass `eval` to use another client.
   */
  client?: unknown;
  /** Custom script runner, used instead of `client`. */
  eval?: RedisEval;
}

// Records are stored as JSON strings. Lua's cjson keeps numbers as doubles, which is exact for epoch ms.
const ACQUIRE = `
local v = redis.call('GET', KEYS[1])
if not v then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return {'acquired'}
end
local rec = cjson.decode(v)
if rec.status == 'completed' then return {'completed', v} end
if tonumber(rec.lockExpiresAt) <= tonumber(ARGV[3]) then
  redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
  return {'taken_over', v}
end
return {'in_progress', v}
`;

const COMPLETE = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
local rec = cjson.decode(v)
if rec.status ~= 'in_progress' or rec.owner ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
return 1
`;

const EXTEND = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
local rec = cjson.decode(v)
if rec.status ~= 'in_progress' or rec.owner ~= ARGV[1] then return 0 end
rec.lockExpiresAt = tonumber(ARGV[2])
redis.call('SET', KEYS[1], cjson.encode(rec), 'KEEPTTL')
return 1
`;

const RELEASE = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
local rec = cjson.decode(v)
if rec.status ~= 'in_progress' or rec.owner ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
return 1
`;

type AnyClient = {
  call?: (...args: unknown[]) => Promise<unknown>;
  sendCommand?: (args: string[]) => Promise<unknown>;
};

function runnerFor(options: RedisStoreOptions): RedisEval {
  if (options.eval) return options.eval;
  const client = options.client as AnyClient | undefined;
  if (!client) throw new TypeError('idempotent-tools: redisStore needs a `client` or an `eval` function.');
  if (typeof client.call === 'function') {
    // ioredis and ioredis Cluster
    return (script, keys, args) => client.call!('EVAL', script, String(keys.length), ...keys, ...args);
  }
  if (typeof client.sendCommand === 'function') {
    // node-redis v4+
    return (script, keys, args) => client.sendCommand!(['EVAL', script, String(keys.length), ...keys, ...args]);
  }
  throw new TypeError('idempotent-tools: unsupported Redis client. Pass an ioredis or node-redis client, or an `eval` function.');
}

const asText = (value: unknown): string => (typeof value === 'string' ? value : Buffer.isBuffer(value) ? value.toString('utf8') : String(value));

/** Store records in Redis. Safe across processes and servers; uses one Lua script per operation. Needs Redis 6 or later. */
export function redisStore(options: RedisStoreOptions): IdempotencyStore {
  const run = runnerFor(options);
  const parse = (value: unknown) => JSON.parse(asText(value)) as IdempotencyRecord;

  return {
    async acquire(key, record, ttlMs, now): Promise<AcquireResult> {
      const out = (await run(ACQUIRE, [key], [JSON.stringify(record), String(ttlMs), String(now)])) as unknown[];
      const status = asText(out[0]);
      if (status === 'acquired') return { status: 'acquired' };
      if (status === 'completed') return { status: 'completed', record: parse(out[1]) };
      if (status === 'taken_over') return { status: 'taken_over', previous: parse(out[1]) };
      return { status: 'in_progress', record: parse(out[1]) };
    },
    async complete(key, owner, record, ttlMs) {
      return Number(await run(COMPLETE, [key], [owner, JSON.stringify(record), String(ttlMs)])) === 1;
    },
    async extend(key, owner, lockExpiresAt) {
      return Number(await run(EXTEND, [key], [owner, String(lockExpiresAt)])) === 1;
    },
    async release(key, owner) {
      await run(RELEASE, [key], [owner]);
    },
    async get(key) {
      const out = await run(`return redis.call('GET', KEYS[1])`, [key], []);
      return out === null || out === undefined || out === false ? undefined : parse(out);
    },
    async delete(key) {
      await run(`return redis.call('DEL', KEYS[1])`, [key], []);
    },
  };
}
