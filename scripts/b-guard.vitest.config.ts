import type { ViteUserConfig } from 'vitest/config';

export default {
  test: {
    include: ['src/bGuard/**/*.test.ts', 'src/components/kitTiming.test.tsx', 'site-worker/b-guard-staging/**/*.test.ts'],
    environment: 'node', fileParallelism: false, maxWorkers: 1, retry: 0, allowOnly: false,
    testTimeout: 30000, hookTimeout: 30000,
  },
} satisfies ViteUserConfig;
