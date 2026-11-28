import { defineConfig, devices } from '@playwright/test'

// 专用命令固定原生后端，不继承另一配置或外部环境的Workers目标。
process.env.E2E_STATIC_RUNTIME = 'vps'

// 双来源独占原生设施；不能沿默认Wrangler全局setup冒原生数据库验收。
export default defineConfig({
  testDir: 'tests/e2e', testMatch: 'static-native-hydration.spec.ts',
  outputDir: '.tmp/static-native-browser/results',
  workers: 1, retries: 0, timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['json', { outputFile: '.tmp/static-native-browser/results.json' }]],
  use: { trace: 'on', screenshot: 'on', locale: 'en-US' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
})
