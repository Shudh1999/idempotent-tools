import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    redis: 'src/redis.ts',
    mongodb: 'src/mongodb.ts',
    'ai-sdk': 'src/ai-sdk.ts',
    mcp: 'src/mcp.ts',
    'openai-agents': 'src/openai-agents.ts',
  },
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'node20',
  splitting: true,
  treeshake: true,
});
