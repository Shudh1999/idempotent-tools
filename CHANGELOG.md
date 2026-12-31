# Changelog

## 0.1.0 (2026-12-31)

First release.

- `createIdempotency()` with `wrap`, `run` and `stream`, keys from tool name and input, `scope`, `key`, `keyArgs`, `ignoreArgs`.
- Lock with heartbeat, waiting for concurrent duplicates, takeover after a crash, `recover()` and `onUnknownOutcome`.
- `cacheErrors`, `isFailure`, `idempotencyKey()` for passing the key on to providers.
- Stores: memory, Redis (ioredis, node-redis, custom eval), MongoDB.
- Adapters: Vercel AI SDK, MCP servers, OpenAI Agents SDK.
