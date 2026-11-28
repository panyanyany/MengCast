import { defineConfig, devices } from '@playwright/test'

// 同一双来源专项运行于真实静态及后端Workers，不使用Node控制代理。
process.env.E2E_STATIC_RUNTIME = 'workers'
export default defineConfig({
  testDir: 'tests/e2e', testMatch: 'static-native-hydration.spec.ts',
  outputDir: '.tmp/static-workers-browser/results',
  workers: 1, retries: 0, timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['json', { outputFile: '.tmp/static-workers-browser/results.json' }]],
  use: { trace: 'on', screenshot: 'on', locale: 'en-US' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
})
