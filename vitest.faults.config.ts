import { defineConfig } from 'vitest/config'

// 故障实验主动终止本次启动的进程；必须显式选择，不属于默认单元或集成套件。
export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    include: ['tests/faults/faults.test.ts'],
    environment: 'node',
    maxWorkers: 1,
    fileParallelism: false,
  },
})
