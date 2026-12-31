import type { CallContext, Idempotency, ToolPolicy } from '../core.js';
import { policyFor, type SelectOptions } from './shared.js';

export interface McpOptions extends SelectOptions {
  /** Also wrap tools whose annotations say `readOnlyHint: true`. Default false: read-only tools stay fresh. */
  includeReadOnly?: boolean;
}

/** Anything with the `registerTool` method of `McpServer` from `@modelcontextprotocol/sdk`. */
export interface McpServerLike {
  registerTool: (...args: any[]) => any;
}

const isError = (result: unknown) => Boolean(result && typeof result === 'object' && (result as { isError?: unknown }).isError === true);

const contextOf = (extra: unknown): Omit<CallContext, 'toolName'> => {
  const id = (extra as { requestId?: string | number } | undefined)?.requestId;
  return { toolCallId: id === undefined ? undefined : String(id), raw: extra };
};

/**
 * Wrap one MCP tool handler `(args, extra) => CallToolResult`.
 * Results with `isError: true` count as failures, so they are not replayed unless `cacheErrors` says so.
 */
export function idempotentMcpHandler<A, E, R>(idem: Idempotency, toolName: string, handler: (args: A, extra: E) => R, policy: ToolPolicy = {}) {
  const merged: ToolPolicy = { isFailure: isError, ...policy };
  return (args: A, extra: E) => idem.run(toolName, args, () => handler(args, extra), merged, { toolName, ...contextOf(extra) });
}

/**
 * Patch an `McpServer` so every tool registered after this call with `registerTool` is idempotent.
 * Call it right after creating the server. Returns the same server.
 */
export function idempotentMcpServer<S extends McpServerLike>(idem: Idempotency, server: S, options: McpOptions = {}): S {
  const original = server.registerTool.bind(server);
  server.registerTool = (name: string, config: Record<string, any>, handler: unknown, ...rest: unknown[]) => {
    const policy = policyFor(name, options);
    const readOnly = config?.annotations?.readOnlyHint === true;
    if (policy === false || typeof handler !== 'function' || (readOnly && !options.includeReadOnly)) {
      return original(name, config, handler, ...rest);
    }
    const fn = handler as (...a: unknown[]) => unknown;
    const merged: ToolPolicy = { isFailure: isError, ...policy };
    // Without an input schema the SDK calls the handler with only `extra`.
    const wrapped = config?.inputSchema === undefined
      ? (extra: unknown) => idem.run(name, {}, () => fn(extra), merged, { toolName: name, ...contextOf(extra) })
      : (args: unknown, extra: unknown) => idem.run(name, args, () => fn(args, extra), merged, { toolName: name, ...contextOf(extra) });
    return original(name, config, wrapped, ...rest);
  };
  return server;
}
