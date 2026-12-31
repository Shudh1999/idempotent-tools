import { execFileSync, execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../..', import.meta.url));

beforeAll(() => {
  if (!existsSync(new URL('../../dist/index.js', import.meta.url))) execSync('npx tsup', { cwd: root, stdio: 'ignore' });
});

it('the retry demo shows two charges without the library and one with it', () => {
  const out = execFileSync(process.execPath, ['examples/retry-demo.mjs'], { cwd: root, encoding: 'utf8' });
  expect(out).toContain('Without idempotent-tools: 2 charge(s), total $51.98');
  expect(out).toContain('With idempotent-tools   : 1 charge(s), total $25.99');
});
