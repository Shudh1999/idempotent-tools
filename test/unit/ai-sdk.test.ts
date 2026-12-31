import { generateText, isStepCount, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createIdempotency, idempotencyKey } from '../../src/index.js';
import { idempotentTool, idempotentTools } from '../../src/ai-sdk.js';

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const call = (toolCallId: string, toolName: string, input: unknown) => ({ type: 'tool-call' as const, toolCallId, toolName, input: JSON.stringify(input) });
const finishTools = { unified: 'tool-calls' as const, raw: undefined };
const finishStop = { unified: 'stop' as const, raw: undefined };

/** A fake model that answers each step from a script, like a real model that retries a tool call. */
const scripted = (steps: Array<Array<ReturnType<typeof call>>>) => {
  let i = 0;
  return new MockLanguageModelV4({
    doGenerate: async () => {
      const content = steps[i++];
      if (!content) return { content: [{ type: 'text', text: 'All done.' }], finishReason: finishStop, usage, warnings: [] };
      return { content, finishReason: finishTools, usage, warnings: [] };
    },
  });
};

describe('Vercel AI SDK round trip', () => {
  it('a model that retries the same order in a later step places it once', async () => {
    const idem = createIdempotency();
    const orders: string[] = [];
    const tools = idempotentTools(idem, {
      placeOrder: tool({
        description: 'Place a food order',
        inputSchema: z.object({ item: z.string(), qty: z.number() }),
        execute: async ({ item, qty }) => {
          orders.push(item);
          return { orderId: `ord_${orders.length}`, item, qty };
        },
      }),
    });
    const result = await generateText({
      model: scripted([
        [call('call_1', 'placeOrder', { item: 'margherita', qty: 1 })],
        // The model did not trust the first result and calls again with a new call id.
        [call('call_2', 'placeOrder', { qty: 1, item: 'margherita' })],
      ]),
      tools,
      stopWhen: isStepCount(5),
      prompt: 'Order one margherita',
    });
    expect(orders).toEqual(['margherita']);
    const outputs = result.steps.flatMap((s) => s.toolResults.map((r) => r.output));
    expect(outputs).toEqual([
      { orderId: 'ord_1', item: 'margherita', qty: 1 },
      { orderId: 'ord_1', item: 'margherita', qty: 1 },
    ]);
    expect(result.text).toBe('All done.');
  });

  it('parallel duplicate tool calls in one step run once', async () => {
    const idem = createIdempotency();
    let sent = 0;
    const tools = idempotentTools(idem, {
      sendEmail: tool({
        inputSchema: z.object({ to: z.string(), body: z.string() }),
        execute: async () => {
          sent++;
          await new Promise((r) => setTimeout(r, 50));
          return 'sent';
        },
      }),
    });
    await generateText({
      model: scripted([[call('a', 'sendEmail', { to: 'x@y.z', body: 'hi' }), call('b', 'sendEmail', { to: 'x@y.z', body: 'hi' }), call('c', 'sendEmail', { to: 'x@y.z', body: 'hi' })]]),
      tools,
      stopWhen: isStepCount(3),
      prompt: 'email',
    });
    expect(sent).toBe(1);
  });

  it('leaves tools in `except` alone, passes options through and exposes the key', async () => {
    const idem = createIdempotency();
    let reads = 0;
    const seen: unknown[] = [];
    const tools = idempotentTools(
      idem,
      {
        getStock: tool({ inputSchema: z.object({ sku: z.string() }), execute: async () => ++reads }),
        reserve: tool({
          inputSchema: z.object({ sku: z.string() }),
          execute: async (_input, options) => {
            seen.push(options.toolCallId, idempotencyKey());
            return 'ok';
          },
        }),
      },
      { except: ['getStock'] },
    );
    await generateText({
      model: scripted([[call('s1', 'getStock', { sku: 'a' })], [call('s2', 'getStock', { sku: 'a' })], [call('r1', 'reserve', { sku: 'a' })]]),
      tools,
      stopWhen: isStepCount(5),
      prompt: 'x',
    });
    expect(reads).toBe(2);
    expect(seen[0]).toBe('r1');
    expect(seen[1]).toBe(idem.keyFor('reserve', { sku: 'a' }));
  });

  it('a failing tool is not stored, so the model can retry it', async () => {
    const idem = createIdempotency();
    let calls = 0;
    const tools = idempotentTools(idem, {
      book: tool({
        inputSchema: z.object({ slot: z.string() }),
        execute: async () => {
          if (++calls === 1) throw new Error('timeout');
          return 'booked';
        },
      }),
    });
    const result = await generateText({
      model: scripted([[call('1', 'book', { slot: '9am' })], [call('2', 'book', { slot: '9am' })], [call('3', 'book', { slot: '9am' })]]),
      tools,
      stopWhen: isStepCount(5),
      prompt: 'x',
    });
    expect(calls).toBe(2);
    const parts = result.steps.flatMap((s) => s.content.filter((c) => c.type === 'tool-result' || c.type === 'tool-error'));
    expect(parts.map((p) => p.type)).toEqual(['tool-error', 'tool-result', 'tool-result']);
  });

  it('streaming (async generator) tools replay their chunks', async () => {
    const idem = createIdempotency();
    let runs = 0;
    const t = idempotentTool(
      idem,
      'deploy',
      tool({
        inputSchema: z.object({ env: z.string() }),
        execute: async function* ({ env }) {
          runs++;
          yield { status: 'starting', env };
          yield { status: 'done', env };
        },
      }),
    );
    const result = await generateText({
      model: scripted([[call('1', 'deploy', { env: 'prod' })], [call('2', 'deploy', { env: 'prod' })]]),
      tools: { deploy: t },
      stopWhen: isStepCount(4),
      prompt: 'x',
    });
    expect(runs).toBe(1);
    const outputs = result.steps.flatMap((s) => s.toolResults.map((r) => r.output));
    expect(outputs).toEqual([
      { status: 'done', env: 'prod' },
      { status: 'done', env: 'prod' },
    ]);
  });

  it('keeps every other tool property and leaves tools without execute untouched', () => {
    const idem = createIdempotency();
    const clientTool = tool({ description: 'ask the user', inputSchema: z.object({ q: z.string() }) });
    const serverTool = tool({ description: 'server', inputSchema: z.object({}), execute: async () => 1 });
    const wrapped = idempotentTools(idem, { clientTool, serverTool });
    expect(wrapped.clientTool).toBe(clientTool);
    expect(wrapped.serverTool.description).toBe('server');
    expect(wrapped.serverTool.inputSchema).toBe(serverTool.inputSchema);
    expect(wrapped.serverTool.execute).not.toBe(serverTool.execute);
  });
});
