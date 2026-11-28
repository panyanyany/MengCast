import { expect, test } from '@playwright/test'
import { content, json, uniqueEmail } from './helpers'

// 配置依赖失败不能冒充服务商未配置，恢复沿真实会话接口读取。
test('登录配置读取故障：不显示未配置，原页重试恢复', async ({ page }) => {
  await page.route('**/api/me', route => route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }))
  await page.goto('/sign-in')
  const failure = page.getByTestId('session-failure')
  await expect(failure).toBeVisible()
  await expect(page.getByText(content.en.signIn.notConfigured, { exact: true })).toHaveCount(0)
  await page.unroute('**/api/me')
  await failure.getByRole('button', { name: content.en.common.retry, exact: true }).click()
  await expect(page.getByTestId('dev-login')).toBeEnabled()
})

test('登录已成功但会话刷新失败：保留邮箱，恢复身份后才回跳', async ({ page }) => {
  await page.goto('/sign-in')
  await expect(page.getByTestId('dev-login')).toBeEnabled()
  const email = uniqueEmail('login-refresh-failure')
  await page.getByTestId('dev-email').fill(email)
  await page.route('**/api/me', route => route.fulfill({ status: 503, json: { error: 'temporarily_unavailable' } }))
  const loggedIn = page.waitForResponse(response => response.url().endsWith('/api/auth/dev-login') && response.request().method() === 'POST')
  await page.getByTestId('dev-login').click()
  expect((await loggedIn).status()).toBe(200)
  const failure = page.getByTestId('session-failure')
  await expect(failure).toBeVisible()
  const panel = page.locator('.card').filter({ has: page.getByTestId('dev-email') })
  await expect(panel.getByRole('alert')).toHaveCount(0)
  await expect(page.getByTestId('dev-email')).toHaveValue(email)
  await expect(page.getByTestId('dev-login')).toBeDisabled()
  expect((await json<{ user: { email: string } }>(page.request.get('/api/me'))).user.email).toBe(email)
  await page.unroute('**/api/me')
  await failure.getByRole('button', { name: content.en.common.retry, exact: true }).click()
  await expect(page).toHaveURL('/dashboard')
})
