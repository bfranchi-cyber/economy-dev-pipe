import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['*.test.mjs'],
    environment: 'node',
    testTimeout: 50,
    hookTimeout: 50,
    pool: 'forks',
    maxWorkers: 1,
  },
});
