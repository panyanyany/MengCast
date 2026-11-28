import { expect, test } from '@playwright/test'
import { site } from '#/config/site'
import { PHOTO, buyPackage, content, devLogin, uniqueEmail } from './helpers'

// 真正生成后的余额刷新失败形成 authenticated+stale；不能用初次 loading 冒充购买保护。
test('已登录会话刷新失败：保留账号及生成结果，暂停购买，恢复后才下单', async ({ page }) => {
  await devLogin(page.request, uniqueEmail('checkout-stale'))
  await buyPackage(page.request, 'starter')
  await page.goto('/')
  await expect(page.getByTestId('account-menu').first()).toBeVisible()
  await page.getByTestId('photo-input').setInputFiles(PHOTO)
  await page.getByTestId('duration-short').click()
  await page.getByTestId('consent').check()
  await expect(page.getByTestId('generate')).toBeEnabled()

  await page.route('**/api/me', route => route.fulfill({ status: 503,
    contentType: 'application/json', body: '{"error":"temporarily_unavailable"}' }))
  let checkouts = 0
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/checkout' && request.method() === 'POST') checkouts++
  })
  await page.getByTestId('generate').click()
  await expect(page.getByTestId('session-failure')).toContainText(content.en.common.refreshFailed)
  await expect(page.getByTestId('account-menu').first()).toBeVisible()
  await expect(page.getByTestId('nav-sign-in')).toHaveCount(0)
  await expect(page.getByTestId('generation-status')).toBeVisible()
  const buy = page.getByTestId(`buy-${site.packages[0]!.id}`)
  await expect(buy).toBeDisabled()
  expect(checkouts).toBe(0)

  // 同一 Provider 重试恢复，不重导航来掩盖旧状态；之后真实下单进入本机 mock 收银台。
  await page.unroute('**/api/me')
  await page.getByTestId('session-failure').getByRole('button', { name: content.en.common.retry }).click()
  await expect(page.getByTestId('session-failure')).toHaveCount(0)
  await expect(buy).toBeEnabled()
  await buy.click()
  await expect(page).toHaveURL(/\/checkout\/mock\?order=/)
  expect(checkouts).toBe(1)
})
