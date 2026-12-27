import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // These tests contact the public RIS service.
    env: { RIS_REQUEST_INTERVAL_MS: '2000', RIS_MAX_CONCURRENCY: '1' },
    include: ['src/__tests__/integration/**/*.test.ts'],
    testTimeout: 30000,
  },
});
