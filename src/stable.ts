import { createHash } from 'node:crypto';

/**
 * Deterministic JSON: object keys are sorted, `undefined` object values are dropped,
 * Dates become ISO strings, bigints become strings, Maps and Sets become sorted arrays.
 * Two inputs that differ only in key order produce the same string.
 */
export function stableStringify(value: unknown): string {
  return JSON.stringify(canonical(value, new WeakSet()));
}

function canonical(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === 'object') {
    if (seen.has(value)) throw new TypeError('idempotent-tools: cannot build a key from arguments with circular references.');
    seen.add(value);
    try {
      if (Array.isArray(value)) return value.map((v) => canonical(v, seen));
      if (value instanceof Map) {
        return [...value.entries()].map(([k, v]) => [canonical(k, seen), canonical(v, seen)]).sort(compareJson);
      }
      if (value instanceof Set) return [...value].map((v) => canonical(v, seen)).sort(compareJson);
      if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64');
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(value).sort()) {
        const v = (value as Record<string, unknown>)[key];
        if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
        out[key] = canonical(v, seen);
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return null;
}

function compareJson(a: unknown, b: unknown): number {
  const x = JSON.stringify(a);
  const y = JSON.stringify(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
