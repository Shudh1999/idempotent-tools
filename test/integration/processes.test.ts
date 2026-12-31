import { type ChildProcess, execSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MONGODB_URL, REDIS_URL, uniq } from './env.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const worker = fileURLToPath(new URL('../fixtures/worker.mjs', import.meta.url));

const start = (args: string[]) => spawn(process.execPath, [worker, ...args], { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });

const finish = (child: ChildProcess) =>
  new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    let out = '';
    let err = '';
    child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
  });

const waitFor = (child: ChildProcess, text: string) =>
  new Promise<void>((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${text}`)), 20_000);
    child.stdout!.on('data', (d) => {
      out += d;
      if (out.includes(text)) {
        clearTimeout(timer);
        resolve();
      }
    });
  });

const resultOf = (out: string) => JSON.parse(out.split('\n').find((l) => l.startsWith('RESULT '))!.slice(7));

const redis = new Redis(REDIS_URL);
const mongo = new MongoClient(MONGODB_URL);

beforeAll(async () => {
  // Workers import the package by name, so they need the built output.
  if (!existsSync(new URL('../../dist/index.js', import.meta.url))) execSync('npx tsup', { cwd: root, stdio: 'ignore' });
  await mongo.connect();
});
afterAll(async () => {
  await mongo.db('idempotent_tools_procs').dropDatabase();
  await mongo.close();
  redis.disconnect();
});

const effectCount = async (backend: string, runId: string) =>
  backend === 'redis'
    ? Number(await redis.get(`effects:${runId}:count`))
    : await mongo.db('idempotent_tools_procs').collection(`effects_${runId}`).countDocuments();

describe.each(['redis', 'mongodb'])('separate processes sharing %s', (backend) => {
  it('8 processes place the same order at once: the side effect happens once and all get the same order', async () => {
    const runId = uniq();
    const results = await Promise.all(Array.from({ length: 8 }, () => finish(start([backend, runId, 'normal']))));
    for (const r of results) expect(r.code, r.err).toBe(0);
    const orders = results.map((r) => resultOf(r.out));
    expect(new Set(orders.map((o) => o.orderId)).size).toBe(1);
    expect(await effectCount(backend, runId)).toBe(1);
  });

  it('a process killed after the side effect: the next process recovers instead of charging again', async () => {
    const runId = uniq();
    const first = start([backend, runId, 'crash-after-effect']);
    await waitFor(first, 'EFFECT_DONE');
    first.kill('SIGKILL');
    const second = await finish(start([backend, runId, 'normal']));
    expect(second.code, second.err).toBe(0);
    const order = resultOf(second.out);
    expect(order.recovered).toBe(true);
    expect(order.orderId).toBe(`ord_${first.pid}`);
    expect(await effectCount(backend, runId)).toBe(1);
  });

  it('different orders from different processes all go through', async () => {
    const runId = uniq();
    const results = await Promise.all(['a', 'b', 'c'].map((sku) => finish(start([backend, runId, 'normal', sku]))));
    for (const r of results) expect(r.code, r.err).toBe(0);
    expect(await effectCount(backend, runId)).toBe(3);
  });
});
