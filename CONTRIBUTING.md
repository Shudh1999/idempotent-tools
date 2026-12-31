# Contributing to idempotent-tools

Thanks for helping. Bug reports, docs fixes, new stores and new framework adapters are all welcome.

## Set up

You need Node.js 22 or later for the dev tools (the published package runs on Node 20+), plus Redis and MongoDB for the integration tests. Docker is the quickest way:

```bash
docker run -d --name idem-redis -p 6379:6379 redis:7
docker run -d --name idem-mongo -p 27017:27017 mongo:8
npm ci
npm run build
npm test
```

Use `REDIS_URL` and `MONGODB_URL` to point the tests somewhere else. `npm run test:unit` runs only the tests that need no database.

## What a change needs

- A test that fails without the change.
- Concurrency in mind. Anything that touches a store must stay atomic for a single key. If you add a store, run it through `test/suites/contract.ts` and `test/suites/behavior.ts` (see `test/integration/redis.test.ts` for how).
- `npm run typecheck`, `npm test` and `./scripts/smoke-pack.sh` passing.
- A line in `CHANGELOG.md` for anything users will notice.
- No new runtime dependencies without an issue first. The package has none today, and framework libraries stay optional peers.

## Adding an adapter

Adapters live in `src/adapters/`. Keep them structural (no runtime import of the framework) and pass a `CallContext` with the framework's tool call id and raw options. Add a round-trip test that runs the real framework with a fake model or client, like `test/unit/ai-sdk.test.ts`.

## Reporting a bug

Open an issue with the library version, the store and framework you use, and the smallest code that shows the problem. If it involves duplicates, say how many processes were running and roughly how long the tool takes.

## Security

Please report security problems privately through GitHub's "Report a vulnerability" button on the Security tab, not in a public issue.
