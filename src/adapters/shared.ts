import type { ToolPolicy } from '../core.js';

/** Choose which tools get idempotency and with what settings. */
export interface SelectOptions {
  /** Only wrap these tools. */
  only?: readonly string[];
  /** Never wrap these tools (for example read-only lookups). */
  except?: readonly string[];
  /** Settings for every wrapped tool, or a function that returns settings per tool (return `false` to skip a tool). */
  policy?: ToolPolicy | ((toolName: string) => ToolPolicy | false | undefined);
}

export function policyFor(name: string, options: SelectOptions | undefined): ToolPolicy | false {
  if (options?.only && !options.only.includes(name)) return false;
  if (options?.except?.includes(name)) return false;
  const p = typeof options?.policy === 'function' ? options.policy(name) : options?.policy;
  if (p === false) return false;
  return p ?? {};
}

export const isAsyncGeneratorFunction = (fn: unknown): boolean =>
  typeof fn === 'function' && Object.prototype.toString.call(fn) === '[object AsyncGeneratorFunction]';
