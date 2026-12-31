# idempotent-tools

**Make AI agent tool calls idempotent.** When a model retries a tool call, a request times out, or a process crashes and resumes, `idempotent-tools` makes sure the side effect happens once: one email, one order, one charge.

Works with the **Vercel AI SDK**, **MCP servers** (Model Context Protocol) and the **OpenAI Agents SDK**, or any async function. Stores: in-memory, **Redis** and **MongoDB**. TypeScript, MIT, no runtime dependencies, nothing to sign up for.

[![CI](https://github.com/Shudh1999/idempotent-tools/actions/workflows/ci.yml/badge.svg)](https://github.com/Shudh1999/idempotent-tools/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/idempotent-tools.svg)](https://www.npmjs.com/package/idempotent-tools)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

```text
$ node examples/retry-demo.mjs
Without idempotent-tools: 2 charge(s), total $51.98
  [idempotent-tools] replayed chargeCard
With idempotent-tools   : 1 charge(s), total $25.99
```

## Why

Agents repeat themselves. A model calls `place_order`, the call is slow, and the model calls it again. An MCP client times out and resends `tools/call`. A serverless function dies halfway through a run and the agent framework replays the step. Two users' browsers retry the same request at once.

For a search tool that is harmless. For `charge_card`, `send_email`, `book_table` or `create_ticket` it means real double charges and duplicate messages. Writing "never call this twice" in the prompt does not fix it, because retries also happen outside the model.

`idempotent-tools` puts the guard in code:

- **Same input, same action, same result.** The first call runs. Repeats get the saved result back without running again.
- **Concurrent duplicates wait.** If the same call is already running, later calls wait for it and share its result.
- **Crashes are handled.** A heartbeat keeps the lock alive while a call runs. If the process dies, the lock expires and a later call can take over, after an optional `recover()` check with your provider.
- **Failures are not saved by default,** so a failed call can be retried. You choose which errors to save.
- **The key reaches your provider.** Call `idempotencyKey()` inside a tool and pass it to Stripe or any API that accepts an idempotency key, so the provider drops duplicates too.

## Install

```bash
npm install idempotent-tools
```

Node.js 20 or later. Add `ioredis` or `redis` for the Redis store, or `mongodb` for the MongoDB store.

## Quick start

```ts
import { createIdempotency } from 'idempotent-tools';

const idem = createIdempotency(); // in-memory store, results kept 24h

const sendEmail = idem.wrap('send_email', async (args: { to: string; subject: string; body: string }) => {
  return mailer.send(args); // runs once per unique input
});

await sendEmail({ to: 'sam@example.com', subject: 'Your receipt', body: '...' }); // sends
await sendEmail({ subject: 'Your receipt', to: 'sam@example.com', body: '...' }); // same input in another order: returns the saved result, sends nothing
```

## Vercel AI SDK

```ts
import { generateText, tool, isStepCount } from 'ai';
import { z } from 'zod';
import { createIdempotency, idempotencyKey } from 'idempotent-tools';
import { idempotentTools } from 'idempotent-tools/ai-sdk';

const idem = createIdempotency();

const tools = idempotentTools(
  idem,
  {
    placeOrder: tool({
      description: 'Place a food order',
      inputSchema: z.object({ item: z.string(), qty: z.number() }),
      execute: async ({ item, qty }) => orders.create({ item, qty }, { idempotencyKey: idempotencyKey() }),
    }),
    getMenu: tool({ inputSchema: z.object({}), execute: async () => menu.list() }),
  },
  { except: ['getMenu'] }, // read-only tools can stay fresh
);

await generateText({ model, tools, stopWhen: isStepCount(5), prompt: 'Order two margheritas' });
```

Streaming tools (`async function*` that yield preliminary results) are supported: repeats replay the same chunks.

## MCP server

```ts
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { createIdempotency } from 'idempotent-tools';
import { idempotentMcpServer } from 'idempotent-tools/mcp';

const idem = createIdempotency();
const server = idempotentMcpServer(idem, new McpServer({ name: 'shop', version: '1.0.0' }));

server.registerTool(
  'place_order',
  { description: 'Place and pay for an order', inputSchema: { customerId: z.string(), item: z.string(), qty: z.number() } },
  async (args) => ({ content: [{ type: 'text', text: JSON.stringify(await shop.order(args)) }] }),
);
```

Every tool registered after `idempotentMcpServer()` is wrapped. Tools with `annotations: { readOnlyHint: true }` are skipped. Results with `isError: true` are treated as failures and are not saved. To wrap a single handler, use `idempotentMcpHandler(idem, name, handler)`.

A complete server is in [`examples/mcp-orders-server.mjs`](examples/mcp-orders-server.mjs).

## OpenAI Agents SDK

```ts
import { Agent, run, tool } from '@openai/agents';
import { z } from 'zod';
import { createIdempotency } from 'idempotent-tools';
import { idempotentAgentTool } from 'idempotent-tools/openai-agents';

const idem = createIdempotency();

const bookTable = tool(
  idempotentAgentTool(idem, {
    name: 'book_table',
    description: 'Book a restaurant table',
    parameters: z.object({ restaurant: z.string(), time: z.string(), people: z.number() }),
    execute: async (input) => bookings.create(input),
  }),
);

await run(new Agent({ name: 'concierge', tools: [bookTable] }), 'Book Olive at 7pm for two');
```

## Use Redis or MongoDB in production

The in-memory store only protects one process. When several servers, workers or serverless instances can run the same tool, use a shared store.

```ts
import { Redis } from 'ioredis';
import { redisStore } from 'idempotent-tools/redis';

const idem = createIdempotency({ store: redisStore({ client: new Redis(process.env.REDIS_URL) }) });
```

Works with `ioredis` (including Cluster) and `redis` (node-redis v4+). For other clients, such as Upstash, pass `eval: (script, keys, args) => ...`. Each operation is one Lua script, so it is atomic.

```ts
import { MongoClient } from 'mongodb';
import { mongoStore } from 'idempotent-tools/mongodb';

const client = await new MongoClient(process.env.MONGODB_URL!).connect();
const idem = createIdempotency({ store: mongoStore({ collection: client.db('app').collection('idempotency') }) });
```

The MongoDB store creates a TTL index on `expiresAt` so old records are removed.

## How the key is built

By default the key is the tool name plus the tool input, with object keys sorted, so `{ a: 1, b: 2 }` and `{ b: 2, a: 1 }` are the same call. That means **two identical calls within `ttl` are treated as one action**. Decide what "the same action" means for each tool:

| Option | Use it when |
| --- | --- |
| `scope: (args, ctx) => userId` | The same input from two users or tenants is two actions. |
| `key: (args) => args.orderId` | Your input already has a business id. If the same key comes with different input, `IdempotencyConflictError` is thrown. |
| `keyArgs: ['to', 'subject']` | Only some fields define the action. |
| `ignoreArgs: ['note', 'requestedAt']` | Some fields change between retries (timestamps, free text the model rewrites). |
| `ttl: '10m'` | Repeats are only likely for a short time, and the same input later is a new action. |
| `enabled: (args) => !args.dryRun` | Some calls should skip idempotency. |

The model can word a retry slightly differently (`"Hi Sam"` vs `"Hi Sam!"`). For writes that matter, a business key (`orderId`, `invoiceId`, `cartId`) is the most reliable choice.

## Crashes and unknown outcomes

While a call runs, its lock is renewed every `lockTtl / 3`. If the process dies, renewal stops, the lock expires after `lockTtl`, and the next call takes over. At that point nobody knows if the first attempt finished its side effect. You decide what happens:

```ts
const charge = idem.wrap('charge', chargeCard, {
  // 1. Ask the provider first. If the charge exists, save and return it instead of charging again.
  // payments.findByKey is your own lookup, e.g. a payment you tagged with idempotencyKey() when creating it.
  recover: async (args, { key }) => {
    const existing = await payments.findByKey(key);
    return existing ? { result: existing } : undefined;
  },
  // 2. If recover() finds nothing: 'rerun' (default) runs again, 'throw' refuses until you check and call idem.forget().
  onUnknownOutcome: 'throw',
});
```

Passing `idempotencyKey()` to your provider is the strongest protection: even a re-run is then dropped on the provider's side.

## Errors

| Error | When |
| --- | --- |
| `IdempotencyInFlightError` | The same call is still running and did not finish within `waitTimeout`. |
| `IdempotencyConflictError` | A caller key was reused with different input. |
| `IdempotencyUnknownOutcomeError` | An earlier attempt vanished mid-way and `onUnknownOutcome` is `'throw'`. |
| `CachedToolError` | A saved failure (see `cacheErrors`) thrown again for a repeat. Has `originalName` and `code`. |

All extend `Error`; the first three extend `IdempotencyError` and carry the `key`. If the store itself is unreachable, the call fails before the tool runs, so nothing happens twice.

## Options

`createIdempotency(options)` sets defaults. `wrap(name, fn, policy)` and the adapters accept the same settings per tool.

| Option | Default | Meaning |
| --- | --- | --- |
| `store` | `memoryStore()` | Where records live. |
| `ttl` | `'24h'` | How long a result is replayed. Number of ms, or `'500ms'`, `'30s'`, `'10m'`, `'24h'`, `'7d'`. |
| `lockTtl` | `'30s'` | How long a lock lives without a heartbeat. |
| `waitTimeout` | `'2m'` | How long a duplicate waits for the running call. |
| `cacheErrors` | `false` | `true`, or `(error) => boolean`, to save failures and replay them. |
| `onUnknownOutcome` | `'rerun'` | `'rerun'` or `'throw'` after a crashed attempt. |
| `prefix` | `'idem:'` | Prefix for every key. |
| `serializer` | JSON | `{ serialize, deserialize }`. Results must survive it: with JSON, Dates come back as strings. Use e.g. superjson for richer types. |
| `onEvent` | none | `(event) => void` for logs and metrics: `executed`, `replayed`, `waiting`, `taken_over`, `recovered`, `failed`, `lock_lost`, `unserializable`, `bypassed`. |

Per tool only: `key`, `scope`, `keyArgs`, `ignoreArgs`, `enabled`, `recover`, `isFailure`.

Other methods: `idem.run(name, args, fn, policy?)`, `idem.stream(name, args, fn, policy?)`, `idem.keyFor(name, args, policy?)`, `idem.forget(name, args, policy?)`, `idem.forgetKey(key)`, `idem.inspect(key)`.

## How it works

1. Build the key from the tool name, scope and input.
2. Atomically create an `in_progress` record that holds a lock (Lua script in Redis, unique `_id` in MongoDB).
3. If a `completed` record exists, return its saved result. If a live lock exists, wait and check again.
4. Run the tool while a heartbeat keeps the lock alive.
5. Save the result as `completed` for `ttl`, or delete the record on failure so a retry can run.

Every store passes the same contract and behaviour tests, including 25 concurrent duplicates in one process, 8 separate OS processes racing for one order, and a process killed with `SIGKILL` right after its side effect.

## Limits

- Results are saved as JSON by default. A result that can't be serialized is not run twice; repeats get a `CachedToolError` that says so.
- The default key treats identical input within `ttl` as one action. Use `scope`, `key` or a shorter `ttl` when that is wrong for a tool.
- Locks use the app servers' clocks. Keep them in sync (NTP); `lockTtl` should be much larger than any clock drift.
- This library protects your side of the call. Exactly-once delivery across systems also needs the provider to honour the key, which is why `idempotencyKey()` exists.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). To run everything locally you need Redis and MongoDB, or Docker:

```bash
docker run -d -p 6379:6379 redis:7 && docker run -d -p 27017:27017 mongo:8
npm ci && npm run build && npm test
```

## License

[MIT](LICENSE) © Shudhanshu Dwivedi
