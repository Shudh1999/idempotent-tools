import { describe, expect, it } from 'vitest';
import { memoryStore } from '../../src/index.js';
import { behaviorSuite } from '../suites/behavior.js';
import { storeContract } from '../suites/contract.js';

behaviorSuite('memory', () => memoryStore());
storeContract('memory', () => memoryStore());

describe('memoryStore limits', () => {
  it('keeps at most maxEntries records', async () => {
    const store = memoryStore({ maxEntries: 3 });
    const now = Date.now();
    for (let i = 0; i < 10; i++) {
      await store.acquire(`k${i}`, { status: 'in_progress', owner: 'o', lockExpiresAt: now + 1000, fingerprint: 'f', createdAt: now }, 60_000, now);
    }
    expect(store.size()).toBe(3);
    expect(await store.get('k9', now)).toBeDefined();
    expect(await store.get('k0', now)).toBeUndefined();
  });
});
