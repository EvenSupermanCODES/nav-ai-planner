import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    fileParallelism: false,
    testTimeout: 15000,
    env: {
      MAPS_MODE: 'fixture',
      LLM_MODE: 'fixture',
      NODE_ENV: 'test',
    },
  },
});
