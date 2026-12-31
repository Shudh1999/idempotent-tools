import { describe, expect, it } from 'vitest';
import type { IdempotencyRecord, IdempotencyStore } from '../../src/index.js';

const rec = (owner: string, now: number, lockMs = 1_000, extra: Partial<IdempotencyRecord> = {}): IdempotencyRecord => ({
  status: 'in_progress',
  owner,
  lockExpiresAt: now + lockMs,
  fingerprint: 'fp',
  createdAt: now,
  ...extra,
});

/** Low-level checks every store must pass. */
export function storeContract(label: string, makeStore: () => Promise<IdempotencyStore> | IdempotencyStore) {
  describe(`${label}: store contract`, () => {
    it('acquire -> in_progress -> complete -> completed', async () => {
      const s = await makeStore();
      const now = Date.now();
      expect(await s.acquire('k', rec('a', now), 60_000, now)).toEqual({ status: 'acquired' });
      const second = await s.acquire('k', rec('b', now), 60_000, now);
      expect(second.status).toBe('in_progress');
      expect(await s.complete('k', 'a', { ...rec('a', now), status: 'completed', result: '{"v":1}' }, 60_000)).toBe(true);
      const third = await s.acquire('k', rec('c', now), 60_000, now);
      expect(third.status).toBe('completed');
      if (third.status === 'completed') expect(third.record.result).toBe('{"v":1}');
    });

    it('only the owner can complete, extend or release', async () => {
      const s = await makeStore();
      const now = Date.now();
      await s.acquire('k', rec('a', now), 60_000, now);
      expect(await s.complete('k', 'intruder', { ...rec('intruder', now), status: 'completed', result: 'x' }, 60_000)).toBe(false);
      expect(await s.extend('k', 'intruder', now + 99_999)).toBe(false);
      await s.release('k', 'intruder');
      expect((await s.get('k', now))?.owner).toBe('a');
      expect(await s.extend('k', 'a', now + 5_000)).toBe(true);
      expect((await s.get('k', now))?.lockExpiresAt).toBe(now + 5_000);
      await s.release('k', 'a');
      expect(await s.get('k', now)).toBeUndefined();
    });

    it('cannot release or extend a completed record', async () => {
      const s = await makeStore();
      const now = Date.now();
      await s.acquire('k', rec('a', now), 60_000, now);
      await s.complete('k', 'a', { ...rec('a', now), status: 'completed', result: 'r' }, 60_000);
      await s.release('k', 'a');
      expect(await s.extend('k', 'a', now + 1)).toBe(false);
      expect((await s.get('k', now))?.status).toBe('completed');
    });

    it('hands an expired lock to the next caller and reports the previous record', async () => {
      const s = await makeStore();
      const now = Date.now();
      await s.acquire('k', rec('dead', now - 10_000, 1), 60_000, now - 10_000);
      const res = await s.acquire('k', rec('b', now), 60_000, now);
      expect(res.status).toBe('taken_over');
      if (res.status === 'taken_over') expect(res.previous.owner).toBe('dead');
      expect((await s.get('k', now))?.owner).toBe('b');
      // The dead owner can no longer complete.
      expect(await s.complete('k', 'dead', { ...rec('dead', now), status: 'completed', result: 'r' }, 60_000)).toBe(false);
    });

    it('stores and returns an error record', async () => {
      const s = await makeStore();
      const now = Date.now();
      await s.acquire('k', rec('a', now), 60_000, now);
      await s.complete('k', 'a', { ...rec('a', now), status: 'completed', error: { name: 'Error', message: 'no', code: 'E1' } }, 60_000);
      const res = await s.acquire('k', rec('b', now), 60_000, now);
      expect(res.status === 'completed' && res.record.error).toEqual({ name: 'Error', message: 'no', code: 'E1' });
    });

    it('lets exactly one of many simultaneous acquires win', async () => {
      const s = await makeStore();
      const now = Date.now();
      const results = await Promise.all(Array.from({ length: 30 }, (_, i) => s.acquire('race', rec(`o${i}`, now), 60_000, now)));
      expect(results.filter((r) => r.status === 'acquired')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'in_progress')).toHaveLength(29);
    });

    it('delete removes any record', async () => {
      const s = await makeStore();
      const now = Date.now();
      await s.acquire('k', rec('a', now), 60_000, now);
      await s.delete('k');
      expect(await s.get('k', now)).toBeUndefined();
      expect((await s.acquire('k', rec('b', now), 60_000, now)).status).toBe('acquired');
    });
  });
}
