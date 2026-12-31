#!/usr/bin/env bash
# Packs the library like `npm publish` would and uses it from a fresh project, in ESM, CommonJS and TypeScript.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cd "$ROOT"
npm run build --silent
TARBALL="$(npm pack --silent --pack-destination "$TMP")"
cd "$TMP"
npm init -y >/dev/null
npm install --silent --no-audit --no-fund "./$TARBALL" typescript@5 @types/node >/dev/null

echo "== files in the package"
tar -tzf "$TARBALL" | sort

cat > esm.mjs <<'JS'
import { createIdempotency, memoryStore, idempotencyKey, IdempotencyConflictError } from 'idempotent-tools';
import { redisStore } from 'idempotent-tools/redis';
import { mongoStore } from 'idempotent-tools/mongodb';
import { idempotentTools, idempotentTool } from 'idempotent-tools/ai-sdk';
import { idempotentMcpServer, idempotentMcpHandler } from 'idempotent-tools/mcp';
import { idempotentAgentTool } from 'idempotent-tools/openai-agents';
for (const f of [createIdempotency, memoryStore, idempotencyKey, redisStore, mongoStore, idempotentTools, idempotentTool, idempotentMcpServer, idempotentMcpHandler, idempotentAgentTool]) if (typeof f !== 'function') throw new Error('missing export');
let n = 0;
const idem = createIdempotency({ store: memoryStore() });
const f = idem.wrap('t', async () => ++n);
await f({ a: 1 }); await f({ a: 1 });
if (n !== 1) throw new Error('not idempotent');
if (!(new IdempotencyConflictError('x') instanceof Error)) throw new Error('bad error class');
console.log('ESM ok');
JS
node esm.mjs

cat > cjs.cjs <<'JS'
const { createIdempotency } = require('idempotent-tools');
const { redisStore } = require('idempotent-tools/redis');
const { idempotentTools } = require('idempotent-tools/ai-sdk');
const { idempotentMcpServer } = require('idempotent-tools/mcp');
const { idempotentAgentTool } = require('idempotent-tools/openai-agents');
const { mongoStore } = require('idempotent-tools/mongodb');
let n = 0;
const idem = createIdempotency();
const f = idem.wrap('t', async () => ++n);
(async () => { await f({}); await f({}); if (n !== 1) throw new Error('not idempotent'); console.log('CJS ok'); })();
JS
node cjs.cjs

cat > use.ts <<'TS'
import { createIdempotency, type IdempotencyEvent } from 'idempotent-tools';
import { redisStore } from 'idempotent-tools/redis';
import { idempotentTools } from 'idempotent-tools/ai-sdk';
const idem = createIdempotency({ ttl: '1h', onEvent: (e: IdempotencyEvent) => void e.type });
const send = idem.wrap('send', async (a: { to: string }) => ({ id: a.to.length }));
const r: Promise<{ id: number }> = send({ to: 'x' });
const tools = idempotentTools(idem, { a: { execute: async (x: { q: string }) => x.q } });
const s: Promise<string> = tools.a.execute!({ q: 'x' });
void r; void s; void redisStore;
TS
for mr in node16 bundler; do
  npx tsc --noEmit --strict --skipLibCheck false --module $([ $mr = bundler ] && echo esnext || echo node16) --moduleResolution $mr --types node use.ts
  echo "TypeScript ($mr) ok"
done
