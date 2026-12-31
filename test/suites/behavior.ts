import { describe, expect, it } from 'vitest';
import {
  CachedToolError,
  IdempotencyConflictError,
  IdempotencyInFlightError,
  IdempotencyUnknownOutcomeError,
  createIdempotency,
  idempotencyKey,
  type IdempotencyEvent,
  type IdempotencyOptions,
  type IdempotencyStore,
} from '../../src/index.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The same behaviour tests run against every store, so memory, Redis and MongoDB are held to one contract.
 * `makeStore` must return a fresh, empty store each time.
 */
export function behaviorSuite(label: string, makeStore: () => Promise<IdempotencyStore> | IdempotencyStore) {
  const setup = async (options: IdempotencyOptions = {}) => {
    const events: IdempotencyEvent[] = [];
    const idem = createIdempotency({ store: await makeStore(), onEvent: (e) => events.push(e), ...options });
    return { idem, events };
  };

  describe(`${label}: core behaviour`, () => {
    it('runs a side effect once for repeated calls with the same input', async () => {
      const { idem, events } = await setup();
      let sent = 0;
      const sendEmail = idem.wrap('send_email', async (args: { to: string; subject: string }) => {
        sent++;
        return { id: `msg_${sent}`, to: args.to };
      });
      const a = await sendEmail({ to: 'a@example.com', subject: 'Hi' });
      const b = await sendEmail({ subject: 'Hi', to: 'a@example.com' }); // same input, other key order
      expect(sent).toBe(1);
      expect(b).toEqual(a);
      expect(events.map((e) => e.type)).toEqual(['executed', 'replayed']);
    });

    it('runs again for different input', async () => {
      const { idem } = await setup();
      let n = 0;
      const fn = idem.wrap('charge', async (args: { amount: number }) => ++n + args.amount * 0);
      await fn({ amount: 1 });
      await fn({ amount: 2 });
      expect(n).toBe(2);
    });

    it('lets 25 concurrent duplicates through exactly once and gives all of them the same result', async () => {
      const { idem } = await setup({ lockTtl: '2s' });
      let runs = 0;
      const placeOrder = idem.wrap('place_order', async (args: { sku: string }) => {
        runs++;
        await sleep(150);
        return { orderId: `ord_${runs}`, sku: args.sku };
      });
      const results = await Promise.all(Array.from({ length: 25 }, () => placeOrder({ sku: 'pizza' })));
      expect(runs).toBe(1);
      for (const r of results) expect(r).toEqual({ orderId: 'ord_1', sku: 'pizza' });
    });

    it('does not store failures by default, so a retry runs again', async () => {
      const { idem } = await setup();
      let calls = 0;
      const flaky = idem.wrap('flaky', async (_args: { x: number }) => {
        calls++;
        if (calls === 1) throw new Error('gateway timeout');
        return 'ok';
      });
      await expect(flaky({ x: 1 })).rejects.toThrow('gateway timeout');
      await expect(flaky({ x: 1 })).resolves.toBe('ok');
      await expect(flaky({ x: 1 })).resolves.toBe('ok');
      expect(calls).toBe(2);
    });

    it('stores failures when cacheErrors is true and throws them again as CachedToolError', async () => {
      const { idem } = await setup({ cacheErrors: true });
      let calls = 0;
      const charge = idem.wrap('charge', async (_args: { card: string }) => {
        calls++;
        const err = new Error('card declined') as Error & { code: string };
        err.code = 'card_declined';
        throw err;
      });
      await expect(charge({ card: 'x' })).rejects.toThrow('card declined');
      const second = await charge({ card: 'x' }).catch((e: unknown) => e);
      expect(second).toBeInstanceOf(CachedToolError);
      expect((second as CachedToolError).code).toBe('card_declined');
      expect((second as CachedToolError).originalName).toBe('Error');
      expect(calls).toBe(1);
    });

    it('stores only the failures that a cacheErrors function picks', async () => {
      const { idem } = await setup({ cacheErrors: (e) => (e as { code?: string }).code === 'card_declined' });
      let calls = 0;
      const charge = idem.wrap('charge', async (args: { kind: string }) => {
        calls++;
        throw Object.assign(new Error(args.kind), { code: args.kind });
      });
      await charge({ kind: 'network' }).catch(() => {});
      await charge({ kind: 'network' }).catch(() => {});
      await charge({ kind: 'card_declined' }).catch(() => {});
      await charge({ kind: 'card_declined' }).catch(() => {});
      expect(calls).toBe(3);
    });

    it('keeps users apart with scope', async () => {
      const { idem } = await setup();
      let n = 0;
      const fn = idem.wrap('refund', async (_args: { userId: string; amount: number }) => ++n, { scope: (a) => a.userId });
      await fn({ userId: 'u1', amount: 5 });
      await fn({ userId: 'u2', amount: 5 });
      await fn({ userId: 'u1', amount: 5 });
      expect(n).toBe(2);
    });

    it('uses only keyArgs, or leaves out ignoreArgs, when building the key', async () => {
      const { idem } = await setup();
      let n = 0;
      const a = idem.wrap('book', async (_x: { room: string; note: string }) => ++n, { keyArgs: ['room'] });
      await a({ room: '101', note: 'late check-in' });
      await a({ room: '101', note: 'Late check in please' });
      expect(n).toBe(1);
      const b = idem.wrap('book2', async (_x: { room: string; requestedAt: string }) => ++n, { ignoreArgs: ['requestedAt'] });
      await b({ room: '1', requestedAt: '10:00' });
      await b({ room: '1', requestedAt: '10:01' });
      expect(n).toBe(2);
    });

    it('accepts a caller key and rejects the same key with different input', async () => {
      const { idem } = await setup();
      let n = 0;
      const pay = idem.wrap('pay', async (_a: { invoiceId: string; amount: number }) => ++n, { key: (a) => `invoice:${a.invoiceId}` });
      await pay({ invoiceId: 'inv_1', amount: 100 });
      await pay({ invoiceId: 'inv_1', amount: 100 });
      expect(n).toBe(1);
      await expect(pay({ invoiceId: 'inv_1', amount: 999 })).rejects.toBeInstanceOf(IdempotencyConflictError);
      expect(n).toBe(1);
    });

    it('throws IdempotencyInFlightError when a duplicate waits longer than waitTimeout', async () => {
      const { idem } = await setup({ waitTimeout: 150, lockTtl: '5s' });
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const slow = idem.wrap('slow', async (_a: { id: number }) => {
        await gate;
        return 'done';
      });
      const first = slow({ id: 1 });
      await sleep(30);
      await expect(slow({ id: 1 })).rejects.toBeInstanceOf(IdempotencyInFlightError);
      release();
      await expect(first).resolves.toBe('done');
      await expect(slow({ id: 1 })).resolves.toBe('done');
    });

    it('keeps the lock alive with a heartbeat while a long call runs', async () => {
      const { idem, events } = await setup({ lockTtl: 120, waitTimeout: '10s' });
      let runs = 0;
      const longJob = idem.wrap('long_job', async (_a: { id: number }) => {
        runs++;
        await sleep(600); // 5x the lock time
        return runs;
      });
      const first = longJob({ id: 1 });
      await sleep(300); // past the first lock expiry; only the heartbeat keeps it
      const second = longJob({ id: 1 });
      expect(await Promise.all([first, second])).toEqual([1, 1]);
      expect(runs).toBe(1);
      expect(events.some((e) => e.type === 'taken_over' || e.type === 'lock_lost')).toBe(false);
    });

    it('exposes the current key inside the tool through idempotencyKey()', async () => {
      const { idem } = await setup();
      const seen: (string | undefined)[] = [];
      const fn = idem.wrap('create_charge', async (_a: { amount: number }) => {
        await sleep(5);
        seen.push(idempotencyKey());
      });
      await fn({ amount: 10 });
      expect(seen[0]).toBe(idem.keyFor('create_charge', { amount: 10 }));
      expect(idempotencyKey()).toBeUndefined();
    });

    it('replays undefined, null, numbers and nested objects exactly', async () => {
      const { idem } = await setup();
      for (const [i, value] of [undefined, null, 0, '', false, { a: [1, { b: null }] }].entries()) {
        let n = 0;
        const fn = idem.wrap(`value_${i}`, async () => {
          n++;
          return value;
        });
        expect(await fn(undefined)).toEqual(value);
        expect(await fn(undefined)).toEqual(value);
        expect(n).toBe(1);
      }
    });

    it('never runs twice when a result cannot be saved, and says why on replay', async () => {
      const { idem, events } = await setup();
      let n = 0;
      const fn = idem.wrap('weird', async () => {
        n++;
        return { big: 1n };
      });
      expect(await fn({})).toEqual({ big: 1n });
      const err = await fn({}).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(CachedToolError);
      expect((err as Error).message).toMatch(/already ran/);
      expect(n).toBe(1);
      expect(events.some((e) => e.type === 'unserializable')).toBe(true);
    });

    it('treats isFailure results like errors', async () => {
      const { idem } = await setup();
      let n = 0;
      const fn = idem.wrap('mcp_like', async () => ({ isError: ++n === 1 }), { isFailure: (r) => r.isError });
      expect(await fn({})).toEqual({ isError: true });
      expect(await fn({})).toEqual({ isError: false });
      expect(await fn({})).toEqual({ isError: false });
      expect(n).toBe(2);
    });

    it('skips idempotency when enabled() returns false', async () => {
      const { idem } = await setup();
      let n = 0;
      const fn = idem.wrap('maybe', async (_a: { dryRun: boolean }) => ++n, { enabled: (a) => !a.dryRun });
      await fn({ dryRun: true });
      await fn({ dryRun: true });
      expect(n).toBe(2);
    });

    it('forget() lets the next call run again', async () => {
      const { idem } = await setup();
      let n = 0;
      const fn = idem.wrap('once', async (_a: { id: number }) => ++n);
      await fn({ id: 1 });
      await idem.forget('once', { id: 1 });
      await fn({ id: 1 });
      expect(n).toBe(2);
    });

    it('streams chunks on the first call and replays the same chunks later', async () => {
      const { idem } = await setup();
      let n = 0;
      const source = async function* () {
        n++;
        yield 'step 1';
        yield 'step 2';
      };
      const collect = async () => {
        const out: string[] = [];
        for await (const c of idem.stream('report', { id: 1 }, source)) out.push(c);
        return out;
      };
      expect(await collect()).toEqual(['step 1', 'step 2']);
      expect(await collect()).toEqual(['step 1', 'step 2']);
      expect(n).toBe(1);
    });

    it('releases the lock when a stream consumer stops early, so the next call runs in full', async () => {
      const { idem } = await setup();
      let n = 0;
      const source = async function* () {
        n++;
        yield 1;
        yield 2;
      };
      for await (const c of idem.stream('partial', { id: 1 }, source)) if (c === 1) break;
      const out: number[] = [];
      for await (const c of idem.stream('partial', { id: 1 }, source)) out.push(c);
      expect(out).toEqual([1, 2]);
      expect(n).toBe(2);
    });
  });

  describe(`${label}: crashes and unknown outcomes`, () => {
    // Simulate a process that took the lock and died: write an in-progress record whose lock has already expired.
    const plantAbandoned = async (idem: ReturnType<typeof createIdempotency>, key: string, fingerprintFrom?: string) => {
      const now = Date.now();
      const res = await idem.store.acquire(
        key,
        { status: 'in_progress', owner: 'dead-process', lockExpiresAt: now - 1, fingerprint: fingerprintFrom ?? 'x', createdAt: now - 5_000 },
        60_000,
        now,
      );
      expect(res.status).toBe('acquired');
    };

    it('re-runs an abandoned call by default (onUnknownOutcome: "rerun")', async () => {
      const { idem, events } = await setup();
      const args = { orderId: 'o1' };
      await plantAbandoned(idem, idem.keyFor('ship', args));
      let n = 0;
      const ship = idem.wrap('ship', async () => ++n);
      expect(await ship(args)).toBe(1);
      expect(await ship(args)).toBe(1);
      expect(events.some((e) => e.type === 'taken_over')).toBe(true);
    });

    it('asks recover() first and uses its result instead of running again', async () => {
      const { idem, events } = await setup();
      const args = { amount: 50 };
      const key = idem.keyFor('charge', args);
      await plantAbandoned(idem, key);
      let ran = 0;
      let checkedKey: string | undefined;
      const charge = idem.wrap('charge', async () => ++ran, {
        recover: async (_a, info) => {
          checkedKey = info.key;
          return { result: 42 }; // the provider says this charge already went through
        },
      });
      expect(await charge(args)).toBe(42);
      expect(await charge(args)).toBe(42);
      expect(ran).toBe(0);
      expect(checkedKey).toBe(key);
      expect(events.some((e) => e.type === 'recovered')).toBe(true);
    });

    it('with onUnknownOutcome "throw", keeps refusing until forget()', async () => {
      const { idem } = await setup({ onUnknownOutcome: 'throw', lockTtl: 50 });
      const args = { to: 'x' };
      await plantAbandoned(idem, idem.keyFor('wire', args));
      let n = 0;
      const wire = idem.wrap('wire', async () => ++n);
      await expect(wire(args)).rejects.toBeInstanceOf(IdempotencyUnknownOutcomeError);
      await sleep(80);
      await expect(wire(args)).rejects.toBeInstanceOf(IdempotencyUnknownOutcomeError);
      expect(n).toBe(0);
      await idem.forget('wire', args);
      expect(await wire(args)).toBe(1);
    });

    it('a waiting duplicate takes over when the first caller dies mid-call', async () => {
      const { idem, events } = await setup({ lockTtl: 100, waitTimeout: '5s' });
      const args = { id: 7 };
      // The "dead" owner holds a lock that is still live for 100 ms and is never renewed.
      const now = Date.now();
      await idem.store.acquire(
        idem.keyFor('job', args),
        { status: 'in_progress', owner: 'dead', lockExpiresAt: now + 100, fingerprint: 'x', createdAt: now },
        60_000,
        now,
      );
      let n = 0;
      const job = idem.wrap('job', async () => ++n);
      const started = Date.now();
      expect(await job(args)).toBe(1);
      expect(Date.now() - started).toBeGreaterThanOrEqual(80);
      expect(events.map((e) => e.type)).toEqual(['waiting', 'taken_over', 'executed']);
    });
  });

  describe(`${label}: expiry`, () => {
    it('runs again after ttl', async () => {
      let clock = Date.now();
      const { idem } = await setup({ now: () => clock, ttl: '1s' });
      let n = 0;
      const fn = idem.wrap('ttl', async () => ++n);
      await fn({});
      clock += 500;
      await fn({});
      expect(n).toBe(1);
      // Store-side expiry uses real time for Redis, so move the fake clock and wait for real expiry too.
      clock += 1_200;
      await sleep(1_100);
      await fn({});
      expect(n).toBe(2);
    });
  });
}
