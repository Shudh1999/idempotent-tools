// An MCP server for a small shop. `place_order` is idempotent: if the client or the model
// retries the same order, the customer is charged once and gets the same order back.
//
// Run:  node examples/mcp-orders-server.mjs   (speaks MCP over stdio)
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createIdempotency, idempotencyKey } from 'idempotent-tools';
import { idempotentMcpServer } from 'idempotent-tools/mcp';

// Use redisStore or mongoStore here when several server processes share the work.
const idem = createIdempotency({ ttl: '24h' });

const server = idempotentMcpServer(idem, new McpServer({ name: 'orders', version: '1.0.0' }));

const orders = new Map();
let charges = 0;

server.registerTool(
  'place_order',
  {
    description: 'Place and pay for an order',
    inputSchema: { customerId: z.string(), item: z.string(), qty: z.number().int().positive() },
  },
  async ({ customerId, item, qty }) => {
    charges++; // in a real app: stripe.paymentIntents.create(..., { idempotencyKey: idempotencyKey() })
    const order = { id: `ord_${orders.size + 1}`, customerId, item, qty, paymentKey: idempotencyKey() };
    orders.set(order.id, order);
    return { content: [{ type: 'text', text: JSON.stringify({ ...order, totalCharges: charges }) }] };
  },
);

// Read-only tools are skipped automatically, so lookups always show fresh data.
server.registerTool(
  'get_order',
  { description: 'Look up an order', inputSchema: { id: z.string() }, annotations: { readOnlyHint: true } },
  async ({ id }) => ({ content: [{ type: 'text', text: JSON.stringify(orders.get(id) ?? null) }] }),
);

await server.connect(new StdioServerTransport());
