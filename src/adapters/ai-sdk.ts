import type { CallContext, Idempotency, ToolPolicy } from '../core.js';
import { isAsyncGeneratorFunction, policyFor, type SelectOptions } from './shared.js';

/** Anything shaped like an AI SDK tool (from `tool()` in the `ai` package). */
export interface AiSdkToolLike {
  execute?: (input: any, options: any) => any;
}

const contextOf = (options: unknown): Omit<CallContext, 'toolName'> => ({
  toolCallId: (options as { toolCallId?: string } | undefined)?.toolCallId,
  raw: options,
});

/**
 * Make one AI SDK tool idempotent. The tool name is used in the key, so use the same name you give the model.
 * Async generator tools (streaming preliminary results) are supported: repeats replay the same chunks.
 */
export function idempotentTool<T extends AiSdkToolLike>(idem: Idempotency, toolName: string, tool: T, policy: ToolPolicy = {}): T {
  const execute = tool.execute;
  if (typeof execute !== 'function') return tool; // client-side tools have nothing to run on the server
  if (isAsyncGeneratorFunction(execute)) {
    return {
      ...tool,
      execute: (input: unknown, options: unknown) =>
        idem.stream(toolName, input, () => execute.call(tool, input, options), policy, { toolName, ...contextOf(options) }),
    };
  }
  return {
    ...tool,
    execute: (input: unknown, options: unknown) =>
      idem.run(toolName, input, () => execute.call(tool, input, options), policy, { toolName, ...contextOf(options) }),
  };
}

/**
 * Make a whole AI SDK tool set idempotent: `generateText({ tools: idempotentTools(idem, tools) })`.
 * Use `except` for read-only tools whose answers should stay fresh.
 */
export function idempotentTools<T extends Record<string, AiSdkToolLike>>(idem: Idempotency, tools: T, options?: SelectOptions): T {
  const out: Record<string, AiSdkToolLike> = {};
  for (const [name, tool] of Object.entries(tools)) {
    const policy = policyFor(name, options);
    out[name] = policy === false ? tool : idempotentTool(idem, name, tool, policy);
  }
  return out as T;
}
