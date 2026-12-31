import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createIdempotency } from '../../src/index.js';
import { idempotentMcpHandler, idempotentMcpServer } from '../../src/mcp.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const text = (r: any) => r.content[0].text as string;

async function connected(server: McpServer) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(b);
  return client;
}

describe('MCP round trip', () => {
  it('repeated and concurrent tools/call requests run the handler once', async () => {
    const idem = createIdempotency();
    const server = idempotentMcpServer(idem, new McpServer({ name: 's', version: '1' }));
    let refunds = 0;
    server.registerTool('refund', { inputSchema: { orderId: z.string(), amount: z.number() } }, async ({ orderId, amount }) => {
      refunds++;
      await new Promise((r) => setTimeout(r, 40));
      return { content: [{ type: 'text', text: `refunded ${amount} on ${orderId} (#${refunds})` }] };
    });
    const client = await connected(server);
    const call = () => client.callTool({ name: 'refund', arguments: { orderId: 'o1', amount: 20 } });
    const results = await Promise.all([call(), call(), call(), call(), call()]);
    results.push(await call());
    expect(refunds).toBe(1);
    expect(new Set(results.map(text))).toEqual(new Set(['refunded 20 on o1 (#1)']));
    await client.close();
  });

  it('does not store isError results, so the client can retry', async () => {
    const idem = createIdempotency();
    const server = idempotentMcpServer(idem, new McpServer({ name: 's', version: '1' }));
    let n = 0;
    server.registerTool('flaky', { inputSchema: { x: z.number() } }, async () =>
      ++n === 1 ? { isError: true, content: [{ type: 'text', text: 'upstream down' }] } : { content: [{ type: 'text', text: `ok ${n}` }] },
    );
    const client = await connected(server);
    expect((await client.callTool({ name: 'flaky', arguments: { x: 1 } })).isError).toBe(true);
    expect(text(await client.callTool({ name: 'flaky', arguments: { x: 1 } }))).toBe('ok 2');
    expect(text(await client.callTool({ name: 'flaky', arguments: { x: 1 } }))).toBe('ok 2');
    await client.close();
  });

  it('a thrown error in the handler is not stored either', async () => {
    const idem = createIdempotency();
    const server = idempotentMcpServer(idem, new McpServer({ name: 's', version: '1' }));
    let n = 0;
    server.registerTool('boom', { inputSchema: { x: z.number() } }, async () => {
      if (++n === 1) throw new Error('kaput');
      return { content: [{ type: 'text', text: 'fine' }] };
    });
    const client = await connected(server);
    const first = await client.callTool({ name: 'boom', arguments: { x: 1 } });
    expect(first.isError).toBe(true);
    expect(text(await client.callTool({ name: 'boom', arguments: { x: 1 } }))).toBe('fine');
    expect(n).toBe(2);
    await client.close();
  });

  it('skips read-only tools unless asked, and supports tools without an input schema', async () => {
    const idem = createIdempotency();
    const server = idempotentMcpServer(idem, new McpServer({ name: 's', version: '1' }));
    let reads = 0;
    let pings = 0;
    server.registerTool('stock', { inputSchema: { sku: z.string() }, annotations: { readOnlyHint: true } }, async () => ({
      content: [{ type: 'text', text: String(++reads) }],
    }));
    server.registerTool('ping_webhook', { description: 'no input' }, async () => ({ content: [{ type: 'text', text: String(++pings) }] }));
    const client = await connected(server);
    await client.callTool({ name: 'stock', arguments: { sku: 'a' } });
    await client.callTool({ name: 'stock', arguments: { sku: 'a' } });
    await client.callTool({ name: 'ping_webhook', arguments: {} });
    await client.callTool({ name: 'ping_webhook', arguments: {} });
    expect(reads).toBe(2);
    expect(pings).toBe(1);
    await client.close();
  });

  it('idempotentMcpHandler wraps a single handler', async () => {
    const idem = createIdempotency();
    const server = new McpServer({ name: 's', version: '1' });
    let n = 0;
    server.registerTool(
      'notify',
      { inputSchema: { msg: z.string() } },
      idempotentMcpHandler(idem, 'notify', async ({ msg }: { msg: string }) => ({ content: [{ type: 'text' as const, text: `${msg} ${++n}` }] })),
    );
    const client = await connected(server);
    await client.callTool({ name: 'notify', arguments: { msg: 'hi' } });
    expect(text(await client.callTool({ name: 'notify', arguments: { msg: 'hi' } }))).toBe('hi 1');
    await client.close();
  });

  it('works end to end over stdio with the example server', async () => {
    if (!existsSync(new URL('../../dist/index.js', import.meta.url))) execSync('npx tsup', { cwd: root, stdio: 'ignore' });
    const transport = new StdioClientTransport({ command: process.execPath, args: ['examples/mcp-orders-server.mjs'], cwd: root, stderr: 'pipe' });
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(transport);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(['get_order', 'place_order']);
    const args = { customerId: 'c1', item: 'pizza', qty: 2 };
    const first = JSON.parse(text(await client.callTool({ name: 'place_order', arguments: args })));
    const retry = JSON.parse(text(await client.callTool({ name: 'place_order', arguments: { qty: 2, item: 'pizza', customerId: 'c1' } })));
    expect(retry).toEqual(first);
    expect(first.totalCharges).toBe(1);
    expect(first.paymentKey).toMatch(/^idem:place_order:/);
    const other = JSON.parse(text(await client.callTool({ name: 'place_order', arguments: { ...args, qty: 3 } })));
    expect(other.totalCharges).toBe(2);
    const looked = JSON.parse(text(await client.callTool({ name: 'get_order', arguments: { id: first.id } })));
    expect(looked.id).toBe(first.id);
    await client.close();
  });
});
