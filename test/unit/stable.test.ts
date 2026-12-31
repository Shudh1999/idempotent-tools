import { describe, expect, it } from 'vitest';
import { stableStringify } from '../../src/index.js';
import { toMs } from '../../src/duration.js';

describe('stableStringify', () => {
  it('ignores object key order, including nested objects', () => {
    expect(stableStringify({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: 'x' } })).toBe(
      stableStringify({ a: { c: 'x', d: [1, { x: 1, y: 2 }] }, b: 1 }),
    );
  });
  it('keeps array order', () => {
    expect(stableStringify([1, 2])).not.toBe(stableStringify([2, 1]));
  });
  it('drops undefined properties like JSON does', () => {
    expect(stableStringify({ a: 1, b: undefined })).toBe(stableStringify({ a: 1 }));
  });
  it('handles Dates, bigints, Maps, Sets and typed arrays', () => {
    const d = new Date('2026-12-31T00:00:00.000Z');
    expect(stableStringify({ d })).toBe('{"d":"2026-12-31T00:00:00.000Z"}');
    expect(stableStringify({ n: 10n })).toBe('{"n":"10n"}');
    expect(stableStringify(new Map([['b', 2], ['a', 1]]))).toBe(stableStringify(new Map([['a', 1], ['b', 2]])));
    expect(stableStringify(new Set([2, 1]))).toBe(stableStringify(new Set([1, 2])));
    expect(stableStringify(new Uint8Array([1, 2, 3]))).toBe('"AQID"');
  });
  it('tells strings and numbers apart', () => {
    expect(stableStringify({ a: 1 })).not.toBe(stableStringify({ a: '1' }));
  });
  it('throws on circular input instead of hanging', () => {
    const a: Record<string, unknown> = {};
    a.self = a;
    expect(() => stableStringify(a)).toThrow(/circular/);
  });
  it('allows the same object twice when it is not circular', () => {
    const shared = { x: 1 };
    expect(stableStringify({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
  });
});

describe('durations', () => {
  it('parses numbers and unit strings', () => {
    expect(toMs(1500, 'ttl')).toBe(1500);
    expect(toMs('250ms', 'ttl')).toBe(250);
    expect(toMs('30s', 'ttl')).toBe(30_000);
    expect(toMs('10m', 'ttl')).toBe(600_000);
    expect(toMs('24h', 'ttl')).toBe(86_400_000);
    expect(toMs('1.5d', 'ttl')).toBe(129_600_000);
  });
  it('rejects bad values', () => {
    expect(() => toMs('soon' as never, 'ttl')).toThrow(/invalid ttl/);
    expect(() => toMs(0, 'ttl')).toThrow(/positive/);
    expect(() => toMs(-5, 'ttl')).toThrow(/positive/);
  });
});
