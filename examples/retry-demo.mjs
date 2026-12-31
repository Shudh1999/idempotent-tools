// See the problem and the fix in 10 seconds, with no API key:
//   npm run build && node examples/retry-demo.mjs
//
// A fake model asks for the same payment twice, the way real models do after a timeout
// or when they "double check". Without idempotency the card is charged twice.
import { generateText, isStepCount, tool } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';
import { createIdempotency, idempotencyKey } from 'idempotent-tools';
import { idempotentTools } from 'idempotent-tools/ai-sdk';

const usage = { inputTokens: { total: 1, noCache: 1 }, outputTokens: { total: 1, text: 1 } };
const callPay = (id) => ({ type: 'tool-call', toolCallId: id, toolName: 'chargeCard', input: JSON.stringify({ customer: 'cus_42', amountCents: 2599 }) });

// Swap this for a real model, e.g. openai('gpt-5') or anthropic('claude-...'). The tools do not change.
const retryingModel = () => {
  let step = 0;
  return new MockLanguageModelV4({
    doGenerate: async () => {
      step++;
      if (step === 1) return { content: [callPay('call_1')], finishReason: { unified: 'tool-calls' }, usage, warnings: [] };
      if (step === 2) return { content: [callPay('call_2')], finishReason: { unified: 'tool-calls' }, usage, warnings: [] }; // the retry
      return { content: [{ type: 'text', text: 'Your order is paid.' }], finishReason: { unified: 'stop' }, usage, warnings: [] };
    },
  });
};

function makeTools(ledger) {
  return {
    chargeCard: tool({
      description: 'Charge the customer card',
      inputSchema: z.object({ customer: z.string(), amountCents: z.number() }),
      execute: async ({ customer, amountCents }) => {
        // In a real app pass idempotencyKey() to Stripe as well, so the provider drops duplicates too.
        ledger.push({ customer, amountCents, key: idempotencyKey() ?? '(none)' });
        return { chargeId: `ch_${ledger.length}`, amountCents };
      },
    }),
  };
}

async function run(label, tools, ledger) {
  await generateText({ model: retryingModel(), tools, stopWhen: isStepCount(5), prompt: 'Pay for order 1001' });
  const total = ledger.reduce((sum, c) => sum + c.amountCents, 0);
  console.log(`${label}: ${ledger.length} charge(s), total $${(total / 100).toFixed(2)}`);
}

const plain = [];
await run('Without idempotent-tools', makeTools(plain), plain);

const safe = [];
const idem = createIdempotency({ onEvent: (e) => e.type !== 'executed' && console.log(`  [idempotent-tools] ${e.type} ${e.toolName}`) });
await run('With idempotent-tools   ', idempotentTools(idem, makeTools(safe)), safe);
