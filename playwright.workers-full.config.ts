import { defineConfig, devices } from '@playwright/test'

const ARTIFACTS = '.tmp/workers-full-browser'
const PORT = process.env.E2E_PORT ?? '3000'
if (!Number.isSafeInteger(Number(PORT)) || Number(PORT) < 1024 || Number(PORT) > 65534) throw new Error('Invalid workers browser port')
process.env.E2E_STATIC_RUNTIME = 'workers'
process.env.E2E_API_ORIGIN = `http://127.0.0.1:${Number(PORT) + 1}`
const BASE_URL = `http://127.0.0.1:${PORT}`

// 复用完整业务用例；浏览器直连独立API，Node控制请求只走受限测试代理。
export default defineConfig({
  testDir: 'tests/e2e', testIgnore: 'static-native-hydration.spec.ts',
  outputDir: `${ARTIFACTS}/test-results`,
  workers: 1, retries: 0, timeout: 90_000, expect: { timeout: 15_000 },
  reporter: [['list'], ['json', { outputFile: `${ARTIFACTS}/results.json` }]],
  use: { baseURL: BASE_URL, trace: 'on', screenshot: 'on', locale: 'en-US',
    storageState: { cookies: [], origins: [{ origin: BASE_URL,
      localStorage: [{ name: 'consent.analytics', value: 'denied' }] }] } },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: { command: 'pnpm exec tsx tests/e2e/workers-full-server.ts',
    url: `${BASE_URL}/`, reuseExistingServer: false, timeout: 300_000,
    gracefulShutdown: { signal: 'SIGTERM', timeout: 120_000 } },
})
