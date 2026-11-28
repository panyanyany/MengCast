import { defineConfig } from 'vitest/config'

/** 独立真实Workers专项需要现有build，不给unit/native增加构建前置。 */
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    include: ['tests/workers/**/*.test.ts'],
    environment: 'node',
    maxWorkers: 1,
    testTimeout: 30_000,
  },
})
