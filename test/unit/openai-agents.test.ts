import { Agent, Runner, tool, Usage, type Model, type ModelRequest, type ModelResponse } from '@openai/agents';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createIdempotency } from '../../src/index.js';
import { idempotentAgentTool } from '../../src/openai-agents.js';

/** A fake model that calls tools from a script, the way a real model would, then answers. */
class ScriptedModel implements Model {
  private step = 0;
  constructor(private readonly script: Array<Array<{ name: string; args: unknown }>>) {}
  async getResponse(_req: ModelRequest): Promise<ModelResponse> {
    const calls = this.script[this.step++];
    if (!calls) {
      return {
        usage: new Usage(),
        output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Done.' }] }],
      };
    }
    return {
      usage: new Usage(),
      output: calls.map((c, i) => ({
        type: 'function_call' as const,
        callId: `call_${this.step}_${i}`,
        name: c.name,
        arguments: JSON.stringify(c.args),
        status: 'completed' as const,
      })),
    };
  }
  // eslint-disable-next-line require-yield
  async *getStreamedResponse(): AsyncIterable<never> {
    throw new Error('not used');
  }
}

const runner = new Runner({ tracingDisabled: true });

describe('OpenAI Agents SDK round trip', () => {
  it('a model that repeats a booking books once', async () => {
    const idem = createIdempotency();
    const bookings: string[] = [];
    const seenCallIds: (string | undefined)[] = [];
    const bookTable = tool(
      idempotentAgentTool(
        idem,
        {
          name: 'book_table',
          description: 'Book a restaurant table',
          parameters: z.object({ restaurant: z.string(), time: z.string(), people: z.number() }),
          execute: async ({ restaurant, time }, _ctx, details) => {
            seenCallIds.push(details?.toolCall?.callId);
            bookings.push(`${restaurant}@${time}`);
            return `Booking #${bookings.length} confirmed at ${restaurant}, ${time}`;
          },
        },
        { scope: (_args, ctx) => (ctx.raw as { context?: { userId?: string } })?.context?.userId },
      ),
    );
    const agent = new Agent({
      name: 'concierge',
      instructions: 'Book tables.',
      tools: [bookTable],
      model: new ScriptedModel([
        [{ name: 'book_table', args: { restaurant: 'Olive', time: '19:00', people: 2 } }],
        [{ name: 'book_table', args: { people: 2, time: '19:00', restaurant: 'Olive' } }],
        [
          { name: 'book_table', args: { restaurant: 'Olive', time: '19:00', people: 2 } },
          { name: 'book_table', args: { restaurant: 'Olive', time: '19:00', people: 2 } },
        ],
      ]),
    });
    const result = await runner.run(agent, 'Book Olive at 7pm for 2', { context: { userId: 'u1' } });
    expect(result.finalOutput).toBe('Done.');
    expect(bookings).toEqual(['Olive@19:00']);
    expect(seenCallIds).toEqual(['call_1_0']);
    const outputs = result.newItems.filter((i) => i.type === 'tool_call_output_item').map((i) => (i as { output: unknown }).output);
    expect(outputs).toHaveLength(4);
    expect(new Set(outputs)).toEqual(new Set(['Booking #1 confirmed at Olive, 19:00']));

    // Another user making the same booking is a different action (scope = userId).
    const agent2 = agent.clone({ model: new ScriptedModel([[{ name: 'book_table', args: { restaurant: 'Olive', time: '19:00', people: 2 } }]]) });
    await runner.run(agent2, 'Book Olive at 7pm for 2', { context: { userId: 'u2' } });
    expect(bookings).toEqual(['Olive@19:00', 'Olive@19:00']);
  });

  it('errors reach the model and are not stored, so a retry runs', async () => {
    const idem = createIdempotency();
    let calls = 0;
    const charge = tool(
      idempotentAgentTool(idem, {
        name: 'charge',
        description: 'Charge a card',
        parameters: z.object({ amount: z.number() }),
        execute: async ({ amount }) => {
          if (++calls === 1) throw new Error('network timeout');
          return `charged ${amount}`;
        },
      }),
    );
    const agent = new Agent({
      name: 'billing',
      tools: [charge],
      model: new ScriptedModel([[{ name: 'charge', args: { amount: 5 } }], [{ name: 'charge', args: { amount: 5 } }], [{ name: 'charge', args: { amount: 5 } }]]),
    });
    const result = await runner.run(agent, 'charge 5');
    const outputs = result.newItems.filter((i) => i.type === 'tool_call_output_item').map((i) => String((i as { output: unknown }).output));
    expect(calls).toBe(2);
    expect(outputs[0]).toMatch(/error occurred/i);
    expect(outputs.slice(1)).toEqual(['charged 5', 'charged 5']);
  });

  it('needs a tool name', () => {
    expect(() => idempotentAgentTool(createIdempotency(), { name: '', execute: () => 1 })).toThrow(/needs the tool `name`/);
  });
});
