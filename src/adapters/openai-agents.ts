import type { CallContext, Idempotency, ToolPolicy } from '../core.js';

/** The options object you pass to `tool()` from `@openai/agents`. */
export interface AgentToolOptionsLike {
  name: string;
  execute: (input: any, context?: any, details?: any) => any;
}

/**
 * Make an OpenAI Agents SDK tool idempotent. Wrap the options you pass to `tool()`:
 * `tool(idempotentAgentTool(idem, { name, description, parameters, execute }))`.
 * Errors still reach the agent through the SDK's `errorFunction`, and are not stored unless `cacheErrors` says so.
 */
export function idempotentAgentTool<T extends AgentToolOptionsLike>(idem: Idempotency, options: T, policy: ToolPolicy = {}): T {
  const { execute, name } = options;
  if (typeof name !== 'string' || !name) throw new TypeError('idempotent-tools: idempotentAgentTool needs the tool `name`.');
  const wrapped = (input: unknown, context?: unknown, details?: unknown) => {
    const callId = (details as { toolCall?: { callId?: string } } | undefined)?.toolCall?.callId;
    const ctx: CallContext = { toolName: name, toolCallId: callId, raw: context };
    return idem.run(name, input, () => execute.call(options, input, context, details), policy, ctx);
  };
  return { ...options, execute: wrapped };
}
